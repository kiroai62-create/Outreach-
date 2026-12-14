import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keywordTopics, parseTopics } from "../src/insights.js";
import { patientKey } from "../src/patients.js";
import { createGatewayServer } from "../src/server.js";
import type { Database } from "../src/db.js";

const API_KEY = "test-api-key";
const root = { "x-api-key": API_KEY };
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function addCall(db: Database, c: { id: string; number: string; direction?: string; answered?: boolean; minutesAgo: number; seconds?: number; transcript?: { role: string; text: string }[]; message?: Record<string, unknown> }) {
  const created = ago(c.minutesAgo);
  const answeredAt = c.answered ? ago(c.minutesAgo - 0.1) : null;
  const endedAt = c.answered ? new Date(Date.parse(answeredAt!) + (c.seconds ?? 60) * 1000).toISOString() : ago(c.minutesAgo - 0.5);
  db.prepare(
    "INSERT INTO calls (id, device_id, remote_number, direction, state, created_at, updated_at, answered_at, ended_at) VALUES (?, 'p1', ?, ?, 'ended', ?, ?, ?, ?)",
  ).run(c.id, c.number, c.direction ?? "incoming", created, created, answeredAt, endedAt);
  if (c.transcript) {
    db.prepare("INSERT INTO transcripts (call_id, lines, updated_at) VALUES (?, ?, ?)").run(c.id, JSON.stringify(c.transcript.map((l) => ({ ...l, at: created }))), created);
  }
  if (c.message) {
    db.prepare("INSERT INTO messages (call_id, body, taken_at) VALUES (?, ?, ?)").run(c.id, JSON.stringify({ callId: c.id, remoteNumber: c.number, takenAt: created, ...c.message }), created);
  }
}

function addChat(db: Database, phone: string, name: string, messages: { dir: "in" | "out"; source: string; body: string; minutesAgo: number; latency?: number }[]) {
  const first = ago(Math.max(...messages.map((m) => m.minutesAgo)));
  const last = ago(Math.min(...messages.map((m) => m.minutesAgo)));
  const id = Number(
    db
      .prepare("INSERT INTO wa_contacts (scope, jid, phone, name, msg_in, msg_out, last_message_at, created_at) VALUES ('default', ?, ?, ?, ?, ?, ?, ?)")
      .run(`${phone}@s.whatsapp.net`, phone, name, messages.filter((m) => m.dir === "in").length, messages.filter((m) => m.dir === "out").length, last, first).lastInsertRowid,
  );
  for (const m of messages) {
    db.prepare("INSERT INTO wa_messages (contact_id, scope, direction, source, body, status, latency_ms, created_at) VALUES (?, 'default', ?, ?, ?, ?, ?, ?)").run(
      id, m.dir, m.source, m.body, m.dir === "in" ? "received" : "sent", m.latency ?? null, ago(m.minutesAgo),
    );
  }
  return id;
}

describe("topics", () => {
  it("finds treatments in Hindi, Hinglish and English", () => {
    expect(keywordTopics("Mujhe root canal karwana hai, kitna kharcha hoga?")).toEqual(expect.arrayContaining(["root_canal", "fees"]));
    expect(keywordTopics("दांत में बहुत दर्द है")).toContain("pain");
    expect(keywordTopics("I want braces for my son")).toContain("braces");
    expect(keywordTopics("Hello")).toEqual(["other"]);
    expect(keywordTopics("mujhe pata nahi")).toEqual(["other"]);
  });

  it("reads the AI's answer and ignores unknown ids", () => {
    expect(parseTopics('Sure: ["implant", "fees", "nonsense"]')).toEqual(["implant", "fees"]);
    expect(parseTopics('["other", "pain"]')).toEqual(["pain"]);
    expect(parseTopics("no idea")).toBeUndefined();
  });

  it("matches a patient by the last 10 digits", () => {
    expect(patientKey("+91 98765-43210")).toBe("9876543210");
    expect(patientKey("919876543210@s.whatsapp.net")).toBe("9876543210");
    expect(patientKey("unknown")).toBeUndefined();
  });
});

describe("detailed analytics", () => {
  function setup() {
    const gateway = createGatewayServer({ apiKey: API_KEY });
    const db = gateway.db;
    addCall(db, { id: "c1", number: "+919876543210", answered: true, seconds: 95, minutesAgo: 120, transcript: [{ role: "agent", text: "Namaste, 32 Teeth Hospital." }, { role: "caller", text: "Root canal ka kitna kharcha hai?" }], message: { callerName: "Asha", reason: "=Wants RCT price", urgency: "high" } });
    addCall(db, { id: "c2", number: "09876543210", minutesAgo: 90 });
    addCall(db, { id: "c3", number: "+918888877777", answered: true, seconds: 30, minutesAgo: 60, transcript: [{ role: "caller", text: "Braces lagwane hain" }] });
    for (let i = 0; i < 55; i++) addCall(db, { id: `bulk${i}`, number: `+9177777${String(i).padStart(5, "0")}`, minutesAgo: 30 });
    addChat(db, "919876543210", "Asha Devi", [
      { dir: "in", source: "customer", body: "Implant ke baare mein jaankari chahiye", minutesAgo: 100 },
      { dir: "out", source: "ai", body: "Namaste! Implant clinic ki speciality hai.", minutesAgo: 99, latency: 2500 },
      { dir: "out", source: "staff", body: "Kal 11 baje aa jaiye.", minutesAgo: 95 },
    ]);
    return { gateway, http: gateway.httpServer, db };
  }

  it("shows WhatsApp numbers and a daily chart for the chosen period", async () => {
    const { http } = setup();
    const r = (await request(http).get("/v1/analytics?days=7&tzOffset=330").set(root).expect(200)).body;
    expect(r.whatsapp.totals).toMatchObject({ received: 1, aiReplies: 1, staffReplies: 1, patients: 1, newContacts: 1, avgReplyMs: 2500 });
    expect(r.whatsapp.daily).toHaveLength(7);
    expect(r.whatsapp.daily.reduce((n: number, d: { received: number }) => n + d.received, 0)).toBe(1);
    expect(r.totals.calls).toBe(58);
  });

  it("lists every call page by page and finds calls by number, name or words", async () => {
    const { http } = setup();
    const first = (await request(http).get("/v1/analytics/calls?days=7&limit=50").set(root).expect(200)).body;
    expect(first).toMatchObject({ total: 58, page: 1, pages: 2 });
    expect(first.calls).toHaveLength(50);
    const second = (await request(http).get("/v1/analytics/calls?days=7&limit=50&page=2").set(root)).body;
    expect(second.calls).toHaveLength(8);

    const byNumber = (await request(http).get("/v1/analytics/calls?days=7&q=98765%2043210").set(root)).body;
    expect(byNumber.calls.map((c: { id: string }) => c.id).sort()).toEqual(["c1", "c2"]);
    const byWords = (await request(http).get("/v1/analytics/calls?days=7&q=braces").set(root)).body;
    expect(byWords.calls.map((c: { id: string }) => c.id)).toEqual(["c3"]);
    const byName = (await request(http).get("/v1/analytics/calls?days=7&q=asha").set(root)).body;
    expect(byName.calls[0]).toMatchObject({ id: "c1", callerName: "Asha", urgency: "high", ai: true, message: true });
    const missed = (await request(http).get("/v1/analytics/calls?days=7&filter=missed&limit=200").set(root)).body;
    expect(missed.total).toBe(56);
    expect((await request(http).get("/v1/analytics/calls?q=%25").set(root)).body.total).toBe(0);
  });

  it("labels calls and chats and counts what patients asked about", async () => {
    const { gateway, http } = setup();
    // No AI set up: keywords.
    await gateway.insights.run(Date.now() + 60 * 60_000);
    const r = (await request(http).get("/v1/analytics?days=7").set(root)).body.topics;
    const ids = Object.fromEntries(r.topics.map((t: { id: string; calls: number; chats: number }) => [t.id, t]));
    expect(ids.root_canal).toMatchObject({ calls: 1, chats: 0 });
    expect(ids.braces).toMatchObject({ calls: 1 });
    expect(ids.implant).toMatchObject({ chats: 1 });
    expect(r.labelled).toBe(3);
    expect(r.pending).toBe(0);

    const calls = (await request(http).get("/v1/analytics/calls?days=7&q=braces").set(root)).body.calls;
    expect(calls[0].topics).toEqual(["braces"]);
  });

  it("uses the AI for labels when a chat model is set, and keywords when it is switched off", async () => {
    const gateway = createGatewayServer({ apiKey: API_KEY, geminiApiKey: "AIzaSyTest-key-123456" });
    addCall(gateway.db, { id: "a1", number: "+919000000001", answered: true, minutesAgo: 30, transcript: [{ role: "caller", text: "Mera daant hil raha hai" }] });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '["extraction"]' } }] }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    expect((await request(gateway.httpServer).post("/v1/analytics/topics/run").set(root).expect(200)).body).toMatchObject({ labelled: 1, pending: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(gateway.insights.forCalls(["a1"]).get("a1")).toEqual(["extraction"]);

    await request(gateway.httpServer).put("/v1/analytics/topics/settings").set(root).send({ ai: false }).expect(200);
    addCall(gateway.db, { id: "a2", number: "+919000000002", answered: true, minutesAgo: 20, transcript: [{ role: "caller", text: "Cleaning karwani hai" }] });
    await gateway.insights.run();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(gateway.insights.forCalls(["a2"]).get("a2")).toEqual(["checkup"]);
  });

  it("exports every call and every WhatsApp message as CSV", async () => {
    const { http } = setup();
    const calls = await request(http).get("/v1/export/calls.csv?days=7&tzOffset=330").set(root).expect(200);
    expect(calls.headers["content-type"]).toContain("text/csv");
    expect(calls.headers["content-disposition"]).toContain("attachment");
    const lines = calls.text.replace(/^\uFEFF/, "").trim().split("\r\n");
    expect(lines).toHaveLength(59);
    expect(calls.text).toContain("Patient: Root canal ka kitna kharcha hai?");
    expect(calls.text).toContain("'=Wants RCT price");
    const wa = await request(http).get("/v1/export/whatsapp.csv?days=7").set(root).expect(200);
    expect(wa.text).toContain("Implant ke baare mein jaankari chahiye");
    expect(wa.text).toContain("Asha Devi");
    expect(wa.text.replace(/^\uFEFF/, "").trim().split("\r\n")).toHaveLength(4);
    expect((await request(http).get("/v1/export/calls.csv")).status).toBe(401);
  });

  it("joins one patient's calls and WhatsApp chat", async () => {
    const { gateway, http } = setup();
    await gateway.insights.run(Date.now() + 60 * 60_000);
    const list = (await request(http).get("/v1/patients?q=asha").set(root).expect(200)).body;
    expect(list.patients).toHaveLength(1);
    expect(list.patients[0]).toMatchObject({ key: "9876543210", name: "Asha Devi", calls: 2, missedCalls: 1, aiCalls: 1, messagesIn: 1, messagesOut: 2 });
    expect(list.patients[0].topics).toEqual(expect.arrayContaining(["root_canal", "fees", "implant"]));
    expect(list.both).toBe(1);
    expect((await request(http).get("/v1/patients?filter=whatsapp").set(root)).body.total).toBe(1);

    const detail = (await request(http).get("/v1/patients/9876543210").set(root).expect(200)).body;
    expect(detail.timeline.filter((t: { type: string }) => t.type === "call")).toHaveLength(2);
    expect(detail.timeline.filter((t: { type: string }) => t.type === "whatsapp")).toHaveLength(3);
    expect(detail.timeline[0].at >= detail.timeline.at(-1).at).toBe(true);
    const call = detail.timeline.find((t: { id: string }) => t.id === "c1");
    expect(call.transcript[1].text).toContain("Root canal");
    expect(call.message.reason).toBe("=Wants RCT price");
    expect((await request(http).get("/v1/patients/0000000000").set(root)).status).toBe(404);
  });
});
