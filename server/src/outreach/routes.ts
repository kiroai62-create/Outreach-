import type { Express, Request, RequestHandler, Response } from "express";
import { csvCell, normalizePhone, parseLeads, type ParsedCsv } from "./csv.js";
import type { OutreachDialer } from "./dialer.js";
import type { SiteKnowledge } from "./site.js";
import type { Campaign, CampaignSettings, Lead, OutreachStore } from "./store.js";

export interface OutreachRouteDeps {
  store: OutreachStore;
  dialer: OutreachDialer;
  site: SiteKnowledge;
  /** Parses a text/csv request body into request.body (a string). */
  csvBody: RequestHandler;
  devices(): { id: string; name?: string; connected: boolean }[];
  /** True when at least one AI provider is set up. */
  aiReady(): boolean;
  transcript(callId: string): { role: string; text: string; at: string }[];
  defaultCountryCode(): string;
  /** The website address changed: places that still carry the old address follow it. */
  siteChanged(before: string, after: string): void;
  errorBody(code: string, message: string): unknown;
}

const MAX_ROWS = 20_000;

export function registerOutreachRoutes(app: Express, deps: OutreachRouteDeps): void {
  const { store, dialer, site } = deps;
  const fail = (response: Response, status: number, code: string, message: string) => response.status(status).json(deps.errorBody(code, message));
  const q = (request: Request, name: string) => {
    const value = request.query[name];
    return typeof value === "string" ? value : undefined;
  };

  /** Campaign settings from the query string or a JSON body. */
  function settingsFrom(source: Record<string, unknown>): Partial<CampaignSettings> {
    const num = (v: unknown) => (v === undefined || v === "" ? undefined : Number(v));
    const days = typeof source.days === "string" ? source.days.split(",").filter(Boolean).map(Number) : Array.isArray(source.days) ? source.days.map(Number) : undefined;
    return {
      startHour: num(source.startHour),
      endHour: num(source.endHour),
      days,
      timezone: typeof source.timezone === "string" ? source.timezone : undefined,
      maxAttempts: num(source.maxAttempts),
      retryMinutes: num(source.retryMinutes),
      callbackMinutes: num(source.callbackMinutes),
      gapSeconds: num(source.gapSeconds),
      maxCallSeconds: num(source.maxCallSeconds),
    };
  }
  const stripUndefined = <T extends object>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && !(typeof v === "number" && Number.isNaN(v)))) as Partial<T>;

  function readCsv(request: Request, response: Response): ParsedCsv | undefined {
    if (typeof request.body !== "string" || !request.body.trim()) {
      fail(response, 400, "NO_FILE", "send the CSV text as the request body (Content-Type: text/csv)");
      return undefined;
    }
    try {
      const parsed = parseLeads(request.body, { countryCode: deps.defaultCountryCode(), defaultCity: q(request, "city"), blocked: store.dncKeys() });
      if (parsed.leads.length > MAX_ROWS) {
        fail(response, 413, "TOO_MANY_ROWS", `a campaign can hold ${MAX_ROWS} numbers; split the file`);
        return undefined;
      }
      return parsed;
    } catch (error) {
      fail(response, 400, "BAD_CSV", error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }

  const withCounts = (c: Campaign) => ({ ...c, counts: store.counts(c.id) });
  const siteView = () => {
    const s = site.view();
    return { url: s.url, manual: s.manual, ok: s.snapshot?.ok ?? false, pages: s.snapshot?.pages ?? 0, chars: s.snapshot?.text.length ?? 0, fetchedAt: s.snapshot?.fetchedAt, error: s.snapshot?.error };
  };

  app.get("/v1/outreach/overview", (_request, response) => {
    response.json({
      campaigns: store.listCampaigns().map(withCounts),
      dnc: store.dncKeys().size,
      site: siteView(),
      devices: deps.devices(),
      aiReady: deps.aiReady(),
    });
  });

  // ---- campaigns ----

  app.post("/v1/outreach/preview", deps.csvBody, (request, response) => {
    const parsed = readCsv(request, response);
    if (!parsed) return;
    const header = (i: number | undefined) => (i === undefined ? null : (parsed.headers[i] ?? null));
    response.json({
      headers: parsed.headers,
      mapping: Object.fromEntries(Object.entries(parsed.mapping).map(([field, index]) => [field, header(index)])),
      valid: parsed.leads.length,
      skipped: parsed.skipped.length,
      skippedRows: parsed.skipped.slice(0, 25),
      mobiles: parsed.leads.filter((l) => l.phone.mobile).length,
      withWebsite: parsed.leads.filter((l) => l.website).length,
      sample: parsed.leads.slice(0, 8).map((l) => ({ name: l.name, phone: l.phone.dial, city: l.city, category: l.category, website: l.website ?? "", extra: l.extra })),
    });
  });

  app.post("/v1/outreach/campaigns", deps.csvBody, (request, response) => {
    const name = (q(request, "name") ?? "").trim();
    if (!name) return fail(response, 400, "NAME_REQUIRED", "give the campaign a name");
    const parsed = readCsv(request, response);
    if (!parsed) return;
    if (!parsed.leads.length) return fail(response, 400, "NO_NUMBERS", "no usable phone numbers in the file");
    const deviceId = q(request, "deviceId");
    if (deviceId && !deps.devices().some((d) => d.id === deviceId)) return fail(response, 404, "NOT_FOUND", "phone not found");
    const campaign = store.createCampaign(
      { name, city: q(request, "city"), offer: q(request, "offer"), deviceId: deviceId || undefined, settings: stripUndefined(settingsFrom(request.query as Record<string, unknown>)) },
      parsed.leads,
    );
    response.status(201).json({ campaign: withCounts(campaign), skipped: parsed.skipped.length, skippedRows: parsed.skipped.slice(0, 25) });
  });

  const campaignOr404 = (request: Request, response: Response) => {
    const campaign = store.getCampaign(String(request.params.id));
    if (!campaign) fail(response, 404, "NOT_FOUND", "campaign not found");
    return campaign;
  };

  app.get("/v1/outreach/campaigns/:id", (request, response) => {
    const campaign = campaignOr404(request, response);
    if (campaign) response.json({ campaign: withCounts(campaign) });
  });

  app.patch("/v1/outreach/campaigns/:id", (request, response) => {
    const campaign = campaignOr404(request, response);
    if (!campaign) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === "string" ? v : undefined);
    const updated = store.updateCampaign(campaign.id, {
      name: text(body.name),
      city: text(body.city),
      offer: text(body.offer),
      deviceId: body.deviceId === null || body.deviceId === "" ? null : text(body.deviceId),
      settings: body.settings && typeof body.settings === "object" ? stripUndefined(settingsFrom(body.settings as Record<string, unknown>)) : undefined,
    });
    response.json({ campaign: withCounts(updated!) });
  });

  app.post("/v1/outreach/campaigns/:id/start", (request, response) => {
    const campaign = campaignOr404(request, response);
    if (!campaign) return;
    if (!deps.aiReady()) return fail(response, 409, "AI_NOT_SET", "add an AI key first (AI providers)");
    if (!store.hasOpenLeads(campaign.id)) return fail(response, 409, "NOTHING_TO_CALL", "every number in this campaign is already done; re-queue some first");
    store.setCampaignStatus(campaign.id, "running");
    dialer.tick();
    const devices = deps.devices();
    const target = campaign.deviceId ? devices.find((d) => d.id === campaign.deviceId) : devices.find((d) => d.connected);
    response.json({
      campaign: withCounts(store.getCampaign(campaign.id)!),
      warning: !target?.connected ? "No phone is online right now. Calls start by themselves once the phone is connected." : undefined,
    });
  });

  app.post("/v1/outreach/campaigns/:id/pause", (request, response) => {
    const campaign = campaignOr404(request, response);
    if (!campaign) return;
    store.setCampaignStatus(campaign.id, "paused");
    response.json({ campaign: withCounts(store.getCampaign(campaign.id)!) });
  });

  app.delete("/v1/outreach/campaigns/:id", (request, response) => {
    const campaign = campaignOr404(request, response);
    if (!campaign) return;
    if (campaign.status === "running") return fail(response, 409, "RUNNING", "pause the campaign before deleting it");
    if (store.counts(campaign.id).calling > 0) return fail(response, 409, "CALL_IN_PROGRESS", "a call of this campaign is in progress; try again in a minute");
    store.deleteCampaign(campaign.id);
    response.status(204).end();
  });

  // ---- leads ----

  app.get("/v1/outreach/campaigns/:id/leads", (request, response) => {
    const campaign = campaignOr404(request, response);
    if (!campaign) return;
    const result = store.listLeads(campaign.id, {
      status: q(request, "status"),
      outcome: q(request, "outcome"),
      q: q(request, "q"),
      limit: Number(q(request, "limit") ?? 50) || 50,
      offset: Number(q(request, "offset") ?? 0) || 0,
    });
    response.json(result);
  });

  app.get("/v1/outreach/leads/:leadId", (request, response) => {
    const lead = store.getLead(String(request.params.leadId));
    if (!lead) return fail(response, 404, "NOT_FOUND", "lead not found");
    response.json({ lead, transcript: lead.callId ? deps.transcript(lead.callId) : [] });
  });

  app.post("/v1/outreach/leads/:leadId/requeue", (request, response) => {
    const lead = store.getLead(String(request.params.leadId));
    if (!lead) return fail(response, 404, "NOT_FOUND", "lead not found");
    if (lead.status === "calling") return fail(response, 409, "CALL_IN_PROGRESS", "this number is being called right now");
    if (store.dncKeys().has(lead.phoneKey)) return fail(response, 409, "DO_NOT_CALL", "this number is on the do-not-call list");
    store.requeue(lead.id);
    const campaign = store.getCampaign(lead.campaignId);
    if (campaign?.status === "completed") store.setCampaignStatus(campaign.id, "paused");
    response.json({ lead: store.getLead(lead.id) });
  });

  app.get("/v1/outreach/campaigns/:id/export.csv", (request, response) => {
    const campaign = campaignOr404(request, response);
    if (!campaign) return;
    const leads = store.allLeads(campaign.id);
    const extraKeys = [...new Set(leads.flatMap((l) => Object.keys(l.extra)))].slice(0, 40);
    const head = ["Name", "Phone", "City", "Category", "Address", "Website", "Email", "Status", "Calls", "Outcome", "Interested in", "Contact person", "Best time", "Notes", "WhatsApp sent", "Last call", "Call seconds", ...extraKeys];
    const row = (l: Lead) => [
      l.name, l.phone, l.city, l.category, l.address, l.website ?? "", l.email, l.status, l.attempts, l.outcome ?? "", l.interestedIn, l.contactName, l.bestTime, l.notes,
      l.linkSent ? "yes" : "", l.lastCallAt ?? "", l.durationS ?? "", ...extraKeys.map((k) => l.extra[k] ?? ""),
    ];
    const csv = [head, ...leads.map(row)].map((r) => r.map(csvCell).join(",")).join("\r\n");
    const file = campaign.name.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase() || "campaign";
    response.setHeader("content-type", "text/csv; charset=utf-8");
    response.setHeader("content-disposition", `attachment; filename="${file}-results.csv"`);
    // The BOM makes Excel read the Hindi text correctly.
    response.send(`\uFEFF${csv}\r\n`);
  });

  // ---- your website, as the AI knows it ----

  app.get("/v1/outreach/site", (_request, response) => response.json({ site: siteView() }));

  app.put("/v1/outreach/site", async (request, response) => {
    const body = (request.body ?? {}) as { url?: unknown; manual?: unknown };
    if (body.url !== undefined && (typeof body.url !== "string" || !/^https?:\/\/\S+$/i.test(body.url.trim()))) {
      return fail(response, 400, "BAD_URL", "enter the full address, for example https://devsarun.io");
    }
    const before = site.view().url;
    site.update({ url: typeof body.url === "string" ? body.url : undefined, manual: typeof body.manual === "string" ? body.manual : undefined });
    if (site.view().url !== before) {
      deps.siteChanged(before, site.view().url);
      await site.refresh().catch(() => undefined);
    }
    response.json({ site: siteView() });
  });

  app.post("/v1/outreach/site/refresh", async (_request, response) => {
    await site.refresh().catch(() => undefined);
    response.json({ site: siteView() });
  });

  // ---- do not call ----

  app.get("/v1/outreach/dnc", (_request, response) => response.json({ numbers: store.dncList() }));

  app.post("/v1/outreach/dnc", (request, response) => {
    const phone = normalizePhone(String((request.body as { phone?: unknown } | undefined)?.phone ?? ""), deps.defaultCountryCode());
    if (!phone) return fail(response, 400, "INVALID_NUMBER", "enter a valid phone number");
    store.addDnc(phone.key, "added by hand");
    response.status(201).json({ ok: true, key: phone.key });
  });

  app.delete("/v1/outreach/dnc/:key", (request, response) => {
    store.removeDnc(String(request.params.key));
    response.status(204).end();
  });

}
