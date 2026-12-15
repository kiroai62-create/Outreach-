import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { csvCell, mapColumns, normalizePhone, normalizeWebsite, parseCsv, parseLeads } from "../src/outreach/csv.js";
import { openDatabase } from "../src/db.js";
import { OutreachStore, normalizeSettings } from "../src/outreach/store.js";
import { OutreachDialer, inCallingWindow } from "../src/outreach/dialer.js";
import { createOutreachBridge, leadBrief } from "../src/outreach/bridge.js";
import { SiteKnowledge, htmlToText, readSite, sameSiteLinks } from "../src/outreach/site.js";

describe("outreach CSV", () => {
  it("parses quotes, BOM, blank lines and other delimiters", () => {
    const rows = parseCsv('\uFEFFname,phone,address\r\n"Raj, Sweets","+91 98765 43210","12 ""Main"" Rd\nPatna"\n\nB,0612 2234567,x\n');
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[1], ["Raj, Sweets", "+91 98765 43210", '12 "Main" Rd\nPatna']);
    assert.equal(parseCsv("a;b;c\n1;2;3")[1]![2], "3");
    assert.equal(parseCsv("a\tb\n1\t2")[1]![1], "2");
  });

  it("normalises the ways Indian numbers are written", () => {
    const p = (s: string) => normalizePhone(s);
    assert.equal(p("+91 98765 43210")!.dial, "+919876543210");
    assert.equal(p("98765-43210")!.whatsapp, "919876543210");
    assert.equal(p("098765 43210")!.dial, "+919876543210");
    assert.equal(p("919876543210")!.dial, "+919876543210");
    assert.equal(p("0612 2234567")!.mobile, false);
    assert.equal(p("0612 2234567")!.dial, "06122234567");
    assert.equal(p("0612 2234567, 98765 43210")!.dial, "+919876543210");
    assert.equal(p("12345"), undefined);
    assert.equal(p(""), undefined);
    assert.equal(p("+1 415 555 0132")!.dial, "+14155550132");
    assert.equal(p("9876543210 / 9123456789")!.key, "9876543210");
    assert.equal(p("00919876543210")!.dial, "+919876543210");
  });

  it("cleans websites", () => {
    assert.equal(normalizeWebsite("www.shop.in/"), "https://www.shop.in");
    assert.equal(normalizeWebsite("N/A"), undefined);
    assert.equal(normalizeWebsite("localhost"), undefined);
  });

  it("reads a Google-Maps style file and keeps every other column as extra detail", () => {
    const csv = [
      "title,categoryName,address,city,phone,website,totalScore,reviewsCount",
      "Raj Sweets,Sweet shop,Boring Road Patna,Patna,+91 98765 43210,rajsweets.in,4.5,120",
      "No Phone,Cafe,x,Patna,,,4.0,10",
      "Dup,Cafe,x,Patna,098765 43210,,4.0,10",
      "Bad,Cafe,x,Patna,123,,4.0,10",
      "Blocked,Cafe,x,Patna,9000000001,,4.0,10",
    ].join("\n");
    const r = parseLeads(csv, { blocked: new Set(["9000000001"]) });
    assert.equal(r.leads.length, 1);
    assert.equal(r.skipped.length, 4);
    assert.equal(r.leads[0]!.name, "Raj Sweets");
    assert.equal(r.leads[0]!.website, "https://rajsweets.in");
    assert.deepEqual(r.leads[0]!.extra, { totalScore: "4.5", reviewsCount: "120" });
    assert.throws(() => parseLeads("a,b\n1,2"), /No phone column/);
    assert.deepEqual(mapColumns(["Business Name", "Mobile No.", "Full Address", "Web Site"]), { name: 0, phone: 1, address: 2, website: 3 });
    assert.equal(parseLeads("name,phone\nA,9876543210", { defaultCity: "Patna" }).leads[0]!.city, "Patna");
    assert.equal(csvCell("=HYPERLINK(x)"), "'=HYPERLINK(x)");
  });
});

function setup() {
  const db = openDatabase();
  const store = new OutreachStore(db);
  const parsed = parseLeads("name,phone,city\nA,9876543210,Patna\nB,9876543211,Patna\nC,0612 2234567,Patna");
  const campaign = store.createCampaign({ name: "Patna shops", city: "Patna", settings: { gapSeconds: 5 } }, parsed.leads);
  return { db, store, campaign };
}

describe("outreach store and calling hours", () => {
  it("clamps settings and knows the calling window in IST", () => {
    const s = normalizeSettings({ startHour: 30, endHour: 5, maxAttempts: 0, timezone: "Nope/Zone", days: [1, 9] });
    assert.equal(s.startHour, 23);
    assert.equal(s.endHour, 24);
    assert.equal(s.maxAttempts, 1);
    assert.equal(s.timezone, "Asia/Kolkata");
    assert.deepEqual(s.days, [1]);
    const d = normalizeSettings({});
    assert.equal(inCallingWindow(d, new Date("2026-12-14T05:30:00Z")), true); // Monday 11:00 IST
    assert.equal(inCallingWindow(d, new Date("2026-12-13T05:30:00Z")), false); // Sunday
    assert.equal(inCallingWindow(d, new Date("2026-12-14T14:30:00Z")), false); // 20:00 IST
  });

  it("stores leads, searches safely, and skips do-not-call numbers", () => {
    const { store, campaign } = setup();
    assert.equal(store.counts(campaign.id).total, 3);
    assert.equal(store.counts(campaign.id).queued, 3);
    const { leads, total } = store.listLeads(campaign.id, { q: "98765" });
    assert.equal(total, 2);
    assert.equal(leads[0]!.name, "A");
    assert.equal(store.listLeads(campaign.id, { q: "%" }).total, 0);
    store.addDnc("9876543211", "x");
    assert.equal(store.counts(campaign.id).skipped, 1);
    assert.ok(store.deleteCampaign(campaign.id));
    assert.equal(store.counts(campaign.id).total, 0);
  });
});

function dialerSetup() {
  const ctx = setup();
  const t = { now: new Date("2026-12-14T05:30:00Z") };
  const calls = new Map<string, any>();
  const placed: { deviceId: string; to: string; meta: any; id: string }[] = [];
  const wrapped: string[] = [];
  let busy = false;
  let connected = true;
  const dialer = new OutreachDialer({
    store: ctx.store,
    devices: () => [{ id: "d1", connected }],
    deviceBusy: () => busy,
    placeCall: (deviceId, to, meta) => {
      const id = `call${placed.length + 1}`;
      placed.push({ deviceId, to, meta, id });
      calls.set(id, { state: "dialing", createdAt: t.now.toISOString() });
      return id;
    },
    hangup: (_d, id) => {
      calls.get(id).hung = true;
    },
    getCall: (id) => calls.get(id),
    wrapUp: (id) => void wrapped.push(id),
    now: () => t.now,
    log: () => {},
  });
  return { ...ctx, calls, placed, wrapped, dialer, t, setBusy: (v: boolean) => (busy = v), setConnected: (v: boolean) => (connected = v) };
}

describe("outreach dialer", () => {
  it("calls one number at a time, in file order, and records the result", () => {
    const x = dialerSetup();
    x.store.setCampaignStatus(x.campaign.id, "running");
    x.dialer.tick();
    assert.equal(x.placed.length, 1);
    assert.equal(x.placed[0]!.to, "+919876543210");
    assert.equal(x.placed[0]!.meta.outreach, true);
    x.dialer.tick();
    assert.equal(x.placed.length, 1, "the second call waits for the first");
    assert.equal(x.store.leadByCall("call1")!.status, "calling");

    const bridge = createOutreachBridge(x.store, () => "");
    x.calls.set("call1", { state: "ended", createdAt: x.t.now.toISOString(), answeredAt: "2026-12-14T05:30:05Z", endedAt: "2026-12-14T05:31:05Z" });
    assert.match(bridge.recordOutcome("call1", { outcome: "interested", notes: "wants website", email: "a@b.in" }), /Saved/);
    x.dialer.onCallUpdate("call1");
    const l1 = x.store.leadByCall("call1")!;
    assert.equal(l1.status, "done");
    assert.equal(l1.outcome, "interested");
    assert.equal(l1.durationS, 60);
    assert.match(l1.notes, /wants website \| Email: a@b.in/);

    x.dialer.tick();
    assert.equal(x.placed.length, 1, "pause between calls");
    x.t.now = new Date(x.t.now.getTime() + 10_000);
    x.dialer.tick();
    assert.equal(x.placed.length, 2);
    assert.equal(x.placed[1]!.to, "+919876543211");
  });

  it("never interrupts a busy phone, waits for the phone and for calling hours, retries no-answers later", () => {
    const x = dialerSetup();
    x.store.setCampaignStatus(x.campaign.id, "running");
    x.setBusy(true);
    x.dialer.tick();
    assert.equal(x.placed.length, 0);
    x.setBusy(false);
    x.setConnected(false);
    x.dialer.tick();
    assert.equal(x.placed.length, 0);
    x.setConnected(true);
    x.t.now = new Date("2026-12-14T16:00:00Z"); // 21:30 IST
    x.dialer.tick();
    assert.equal(x.placed.length, 0);
    x.t.now = new Date("2026-12-14T05:30:00Z");
    x.dialer.tick();
    assert.equal(x.placed.length, 1);
    x.t.now = new Date(x.t.now.getTime() + 80_000);
    x.dialer.tick();
    assert.equal(x.calls.get("call1").hung, true, "a call that rings too long is cut");
    x.calls.set("call1", { ...x.calls.get("call1"), state: "ended" });
    x.dialer.onCallUpdate("call1");
    const l = x.store.leadByCall("call1")!;
    assert.equal(l.status, "queued");
    assert.ok(Date.parse(l.nextAttemptAt!) > x.t.now.getTime());
    x.t.now = new Date(x.t.now.getTime() + 30_000);
    x.dialer.tick();
    assert.equal(x.placed[1]!.to, "+919876543211", "the retry is due later, so the next number goes first");
  });

  it("gives up after the maximum tries, honours do-not-call, and completes the campaign", () => {
    const x = dialerSetup();
    x.store.updateCampaign(x.campaign.id, { settings: { maxAttempts: 1 } });
    x.store.setCampaignStatus(x.campaign.id, "running");
    const bridge = createOutreachBridge(x.store, () => "");
    for (let i = 1; i <= 3; i++) {
      x.t.now = new Date(x.t.now.getTime() + 60_000);
      x.dialer.tick();
      assert.equal(x.placed.length, i);
      const id = `call${i}`;
      if (i === 2) {
        x.calls.set(id, { state: "ended", createdAt: "", answeredAt: "2026-12-14T05:30:05Z", endedAt: "2026-12-14T05:31:05Z" });
        bridge.recordOutcome(id, { outcome: "do_not_call" });
      } else x.calls.set(id, { state: "failed", createdAt: "" });
      x.dialer.onCallUpdate(id);
    }
    assert.equal(x.store.counts(x.campaign.id).unreached, 2);
    assert.equal(x.store.counts(x.campaign.id).doNotCall, 1);
    assert.ok(x.store.dncKeys().has("9876543211"));
    x.t.now = new Date(x.t.now.getTime() + 60_000);
    x.dialer.tick();
    assert.equal(x.store.getCampaign(x.campaign.id)!.status, "completed");
  });

  it("retries an instant hang-up, reschedules 'call back later', and asks the AI to wrap up before cutting a long call", () => {
    const x = dialerSetup();
    x.store.setCampaignStatus(x.campaign.id, "running");
    x.dialer.tick();
    x.calls.set("call1", { state: "ended", createdAt: "", answeredAt: "2026-12-14T05:30:05Z", endedAt: "2026-12-14T05:30:08Z" });
    x.dialer.onCallUpdate("call1");
    assert.equal(x.store.leadByCall("call1")!.status, "queued");
    x.t.now = new Date(x.t.now.getTime() + 20_000);
    x.dialer.tick();
    const bridge = createOutreachBridge(x.store, () => "");
    x.calls.set("call2", { state: "active", createdAt: x.t.now.toISOString(), answeredAt: x.t.now.toISOString() });
    x.t.now = new Date(x.t.now.getTime() + 440_000);
    x.dialer.tick();
    assert.deepEqual(x.wrapped, ["call2"], "the AI is asked to finish politely 45 s before the limit");
    assert.equal(x.calls.get("call2").hung, undefined, "not cut yet");
    x.t.now = new Date(x.t.now.getTime() + 30_000);
    x.dialer.tick();
    assert.deepEqual(x.wrapped, ["call2"], "asked only once");
    assert.equal(x.calls.get("call2").hung, undefined, "still in the grace time after the limit");
    x.t.now = new Date(x.t.now.getTime() + 45_000);
    x.dialer.tick();
    assert.equal(x.calls.get("call2").hung, true, "cut after the limit and its grace time");
    bridge.recordOutcome("call2", { outcome: "call_back_later", bestTime: "kal 11 baje", notes: "busy in a meeting" });
    x.calls.set("call2", { state: "ended", createdAt: "", answeredAt: "2026-12-14T05:30:30Z", endedAt: "2026-12-14T05:35:30Z" });
    x.dialer.onCallUpdate("call2");
    const l = x.store.leadByCall("call2")!;
    assert.equal(l.status, "queued");
    assert.equal(l.bestTime, "kal 11 baje");
    assert.match(leadBrief(l, "Patna"), /Earlier call/);
  });
});

describe("outreach bridge and website text", () => {
  it("describes the business to the AI", () => {
    const { store, campaign } = setup();
    const leads = store.listLeads(campaign.id).leads;
    const brief = leadBrief(leads[0]!, "Patna");
    assert.match(brief, /Business name: A/);
    assert.match(brief, /ending in 3210/);
    assert.match(brief, /none listed/);
    assert.match(leadBrief(leads[2]!, "Patna"), /landline/);
    const bridge = createOutreachBridge(store, () => "k");
    assert.equal(bridge.leadForCall("nope"), undefined);
    assert.match(bridge.recordOutcome("nope", { outcome: "interested" }), /not part of a campaign/);
  });

  it("reads a site, survives blocking, and keeps old text when a refresh fails", async () => {
    const html = `<html><head><title>Arun &amp; Co</title><meta name="description" content="Websites and AI"><style>.x{}</style><script>var a=1</script></head><body><h1>Services</h1><p>We build websites.</p><a href="/services">Services</a><a href="https://other.com/x">x</a><a href="/img.png">i</a></body></html>`;
    const text = htmlToText(html);
    assert.match(text, /Arun & Co/);
    assert.match(text, /We build websites/);
    assert.doesNotMatch(text, /var a=1/);
    assert.deepEqual(sameSiteLinks(html, new URL("https://devsarun.io")), ["https://devsarun.io/services"]);
    const long = "<p>" + "We build websites and AI calling agents for local businesses. ".repeat(5) + "</p>";
    const fetcher = async (url: string) => (url.endsWith("/missing") ? new Response("", { status: 404 }) : new Response(`<body>${long}<a href="/services">s</a><a href="/missing">m</a></body>`, { status: 200 }));
    const snap = await readSite("devsarun.io", fetcher);
    assert.equal(snap.ok, true);
    assert.equal(snap.pages, 2);
    const blocked = await readSite("https://devsarun.io", async () => new Response("no", { status: 403 }));
    assert.equal(blocked.ok, false);
    assert.match(blocked.error!, /403/);
    const mem = new Map<string, unknown>();
    const settings = { get: (k: string) => mem.get(k) as any, set: (k: string, v: unknown) => void mem.set(k, v) };
    const sk = new SiteKnowledge(settings, "https://devsarun.io", fetcher);
    sk.update({ manual: "We do websites." });
    await sk.refresh();
    assert.match(sk.forPrompt(), /We do websites/);
    assert.match(sk.forPrompt(), /Say it aloud as "devsarun dot io"/);
    assert.match(sk.forPrompt(), /We build websites and AI calling/);
    const failing = new SiteKnowledge(settings, "https://devsarun.io", async () => new Response("", { status: 403 }));
    await failing.refresh();
    assert.match(failing.forPrompt(), /We build websites and AI calling/);
  });
});
