import { randomUUID } from "node:crypto";
import type { Database } from "../db.js";
import type { ParsedLead } from "./csv.js";

export type CampaignStatus = "draft" | "running" | "paused" | "completed";
export type LeadStatus = "queued" | "calling" | "done" | "unreached" | "skipped";

export const OUTCOMES = ["interested", "call_back_later", "not_interested", "wrong_number", "do_not_call", "no_decision"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface CampaignSettings {
  /** Calls are only placed from startHour (inclusive) to endHour (exclusive), in `timezone`. */
  startHour: number;
  endHour: number;
  /** 0 = Sunday ... 6 = Saturday. */
  days: number[];
  timezone: string;
  /** Calls per number, counting every try (no answer, busy, call back later). */
  maxAttempts: number;
  /** Wait before trying a number that did not answer. */
  retryMinutes: number;
  /** Wait before calling back someone who asked for a later time. */
  callbackMinutes: number;
  /** Pause between the end of one call and the start of the next. */
  gapSeconds: number;
  /** The call is ended by the server after this long. */
  maxCallSeconds: number;
}

export const DEFAULT_CAMPAIGN_SETTINGS: CampaignSettings = {
  startHour: 10,
  endHour: 19,
  days: [1, 2, 3, 4, 5, 6],
  timezone: "Asia/Kolkata",
  maxAttempts: 3,
  retryMinutes: 120,
  callbackMinutes: 180,
  gapSeconds: 20,
  maxCallSeconds: 480,
};

export interface Campaign {
  id: string;
  name: string;
  city: string;
  /** What to pitch in this campaign (optional; the AI otherwise uses what it knows about the services). */
  offer: string;
  status: CampaignStatus;
  deviceId?: string;
  settings: CampaignSettings;
  createdAt: string;
  updatedAt: string;
}

export interface Lead {
  id: string;
  campaignId: string;
  row: number;
  name: string;
  phone: string;
  phoneKey: string;
  waNumber?: string;
  address: string;
  website?: string;
  city: string;
  category: string;
  email: string;
  extra: Record<string, string>;
  status: LeadStatus;
  attempts: number;
  nextAttemptAt?: string;
  callId?: string;
  outcome?: Outcome;
  notes: string;
  bestTime: string;
  contactName: string;
  interestedIn: string;
  linkSent: boolean;
  lastCallAt?: string;
  durationS?: number;
  createdAt: string;
  updatedAt: string;
}

export interface Counts {
  total: number;
  queued: number;
  calling: number;
  done: number;
  unreached: number;
  skipped: number;
  interested: number;
  callBackLater: number;
  notInterested: number;
  wrongNumber: number;
  doNotCall: number;
  noDecision: number;
  linkSent: number;
}

interface LeadRow {
  id: string;
  campaign_id: string;
  row_no: number;
  name: string;
  phone: string;
  phone_key: string;
  wa_number: string | null;
  address: string;
  website: string | null;
  city: string;
  category: string;
  email: string;
  extra: string;
  status: LeadStatus;
  attempts: number;
  next_attempt_at: string | null;
  call_id: string | null;
  outcome: Outcome | null;
  notes: string;
  best_time: string;
  contact_name: string;
  interested_in: string;
  link_sent: number;
  last_call_at: string | null;
  duration_s: number | null;
  created_at: string;
  updated_at: string;
}

interface CampaignRow {
  id: string;
  name: string;
  city: string;
  offer: string;
  status: CampaignStatus;
  device_id: string | null;
  settings: string;
  created_at: string;
  updated_at: string;
}

const LEAD_COLUMNS = {
  status: "status",
  attempts: "attempts",
  nextAttemptAt: "next_attempt_at",
  callId: "call_id",
  outcome: "outcome",
  notes: "notes",
  bestTime: "best_time",
  contactName: "contact_name",
  interestedIn: "interested_in",
  linkSent: "link_sent",
  lastCallAt: "last_call_at",
  durationS: "duration_s",
} as const;

export interface LeadPatch {
  status?: LeadStatus;
  attempts?: number;
  nextAttemptAt?: string | null;
  callId?: string | null;
  outcome?: Outcome | null;
  notes?: string;
  bestTime?: string;
  contactName?: string;
  interestedIn?: string;
  linkSent?: boolean;
  lastCallAt?: string | null;
  durationS?: number | null;
}

export function normalizeSettings(input: Partial<CampaignSettings> | undefined): CampaignSettings {
  const d = DEFAULT_CAMPAIGN_SETTINGS;
  const int = (v: unknown, min: number, max: number, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  const startHour = int(input?.startHour, 0, 23, d.startHour);
  let endHour = int(input?.endHour, 1, 24, d.endHour);
  if (endHour <= startHour) endHour = Math.min(24, startHour + 1);
  const days = Array.isArray(input?.days) ? [...new Set(input!.days.map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 6))] : d.days;
  let timezone = d.timezone;
  if (typeof input?.timezone === "string" && input.timezone.trim()) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: input.timezone.trim() });
      timezone = input.timezone.trim();
    } catch {
      /* unknown zone: keep the default */
    }
  }
  return {
    startHour,
    endHour,
    days: days.length ? days.sort() : d.days,
    timezone,
    maxAttempts: int(input?.maxAttempts, 1, 10, d.maxAttempts),
    retryMinutes: int(input?.retryMinutes, 1, 24 * 60, d.retryMinutes),
    callbackMinutes: int(input?.callbackMinutes, 1, 24 * 60, d.callbackMinutes),
    gapSeconds: int(input?.gapSeconds, 5, 600, d.gapSeconds),
    maxCallSeconds: int(input?.maxCallSeconds, 60, 1800, d.maxCallSeconds),
  };
}

export class OutreachStore {
  constructor(private readonly db: Database) {}

  // ---- campaigns ----

  createCampaign(
    input: { name: string; city?: string; offer?: string; deviceId?: string; settings?: Partial<CampaignSettings> },
    leads: ParsedLead[],
  ): Campaign {
    const id = randomUUID();
    const now = new Date().toISOString();
    const settings = normalizeSettings(input.settings);
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO campaigns (id, name, city, offer, status, device_id, settings, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
        )
        .run(id, input.name.trim().slice(0, 120), (input.city ?? "").trim().slice(0, 80), (input.offer ?? "").trim().slice(0, 2000), input.deviceId ?? null, JSON.stringify(settings), now, now);
      const insert = this.db.prepare(
        `INSERT INTO leads (id, campaign_id, row_no, name, phone, phone_key, wa_number, address, website, city, category, email, extra, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const lead of leads) {
        insert.run(
          randomUUID(), id, lead.row, lead.name.slice(0, 200), lead.phone.dial, lead.phone.key, lead.phone.whatsapp ?? null,
          lead.address.slice(0, 400), lead.website ?? null, lead.city.slice(0, 80), lead.category.slice(0, 120), lead.email.slice(0, 200),
          JSON.stringify(lead.extra), now, now,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getCampaign(id)!;
  }

  getCampaign(id: string): Campaign | undefined {
    const row = this.db.prepare("SELECT * FROM campaigns WHERE id = ?").get(id) as unknown as CampaignRow | undefined;
    return row ? campaign(row) : undefined;
  }

  listCampaigns(): Campaign[] {
    return (this.db.prepare("SELECT * FROM campaigns ORDER BY created_at DESC").all() as unknown as CampaignRow[]).map(campaign);
  }

  runningCampaigns(): Campaign[] {
    return (this.db.prepare("SELECT * FROM campaigns WHERE status = 'running' ORDER BY created_at").all() as unknown as CampaignRow[]).map(campaign);
  }

  updateCampaign(id: string, patch: { name?: string; city?: string; offer?: string; deviceId?: string | null; settings?: Partial<CampaignSettings> }): Campaign | undefined {
    const current = this.getCampaign(id);
    if (!current) return undefined;
    const settings = patch.settings ? normalizeSettings({ ...current.settings, ...patch.settings }) : current.settings;
    this.db
      .prepare("UPDATE campaigns SET name = ?, city = ?, offer = ?, device_id = ?, settings = ?, updated_at = ? WHERE id = ?")
      .run(
        (patch.name ?? current.name).trim().slice(0, 120) || current.name,
        (patch.city ?? current.city).trim().slice(0, 80),
        (patch.offer ?? current.offer).trim().slice(0, 2000),
        patch.deviceId === undefined ? (current.deviceId ?? null) : patch.deviceId,
        JSON.stringify(settings),
        new Date().toISOString(),
        id,
      );
    return this.getCampaign(id);
  }

  setCampaignStatus(id: string, status: CampaignStatus): void {
    this.db.prepare("UPDATE campaigns SET status = ?, updated_at = ? WHERE id = ?").run(status, new Date().toISOString(), id);
  }

  deleteCampaign(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM campaigns WHERE id = ?").run(id).changes) > 0;
  }

  counts(campaignId: string): Counts {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
          SUM(status = 'queued') AS queued, SUM(status = 'calling') AS calling, SUM(status = 'done') AS done,
          SUM(status = 'unreached') AS unreached, SUM(status = 'skipped') AS skipped,
          SUM(outcome = 'interested') AS interested, SUM(outcome = 'call_back_later') AS callBackLater,
          SUM(outcome = 'not_interested') AS notInterested, SUM(outcome = 'wrong_number') AS wrongNumber,
          SUM(outcome = 'do_not_call') AS doNotCall, SUM(outcome = 'no_decision') AS noDecision,
          SUM(link_sent = 1) AS linkSent
         FROM leads WHERE campaign_id = ?`,
      )
      .get(campaignId) as unknown as Record<keyof Counts, number | null>;
    const out = {} as Counts;
    for (const k of Object.keys(row) as (keyof Counts)[]) out[k] = Number(row[k] ?? 0);
    return out;
  }

  // ---- leads ----

  getLead(id: string): Lead | undefined {
    const row = this.db.prepare("SELECT * FROM leads WHERE id = ?").get(id) as unknown as LeadRow | undefined;
    return row ? lead(row) : undefined;
  }

  /** The most recent lead with this number (last 10 digits), in any campaign. */
  leadByPhone(phone: string): Lead | undefined {
    const key = phone.replace(/\D/g, "").slice(-10);
    if (key.length < 8) return undefined;
    const row = this.db.prepare("SELECT * FROM leads WHERE phone_key = ? ORDER BY updated_at DESC LIMIT 1").get(key) as unknown as LeadRow | undefined;
    return row ? lead(row) : undefined;
  }

  leadByCall(callId: string): Lead | undefined {
    const row = this.db.prepare("SELECT * FROM leads WHERE call_id = ? ORDER BY updated_at DESC LIMIT 1").get(callId) as unknown as LeadRow | undefined;
    return row ? lead(row) : undefined;
  }

  listLeads(campaignId: string, filter: { status?: string; outcome?: string; q?: string; limit?: number; offset?: number } = {}): { leads: Lead[]; total: number } {
    const where = ["campaign_id = ?"];
    const args: (string | number)[] = [campaignId];
    if (filter.status) {
      where.push("status = ?");
      args.push(filter.status);
    }
    if (filter.outcome) {
      where.push("outcome = ?");
      args.push(filter.outcome);
    }
    if (filter.q?.trim()) {
      where.push("(name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR city LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\')");
      const like = `%${filter.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      args.push(like, like, like, like, like);
    }
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
    const offset = Math.max(filter.offset ?? 0, 0);
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM leads WHERE ${where.join(" AND ")}`).get(...args) as { n: number }).n);
    const rows = this.db.prepare(`SELECT * FROM leads WHERE ${where.join(" AND ")} ORDER BY row_no LIMIT ? OFFSET ?`).all(...args, limit, offset) as unknown as LeadRow[];
    return { leads: rows.map(lead), total };
  }

  allLeads(campaignId: string): Lead[] {
    return (this.db.prepare("SELECT * FROM leads WHERE campaign_id = ? ORDER BY row_no").all(campaignId) as unknown as LeadRow[]).map(lead);
  }

  /** The next number to call: queued and due, in file order. */
  nextLead(campaignId: string, nowIso: string): Lead | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM leads WHERE campaign_id = ? AND status = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY (next_attempt_at IS NOT NULL), row_no LIMIT 1`,
      )
      .get(campaignId, nowIso) as unknown as LeadRow | undefined;
    return row ? lead(row) : undefined;
  }

  callingLeads(): Lead[] {
    return (this.db.prepare("SELECT * FROM leads WHERE status = 'calling'").all() as unknown as LeadRow[]).map(lead);
  }

  /** Still has work: queued (now or later) or in a call. */
  hasOpenLeads(campaignId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM leads WHERE campaign_id = ? AND status IN ('queued','calling') LIMIT 1").get(campaignId));
  }

  updateLead(id: string, patch: LeadPatch): void {
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    for (const [field, column] of Object.entries(LEAD_COLUMNS)) {
      const value = (patch as Record<string, unknown>)[field];
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      args.push(typeof value === "boolean" ? (value ? 1 : 0) : (value as string | number | null));
    }
    if (!sets.length) return;
    sets.push("updated_at = ?");
    args.push(new Date().toISOString(), id);
    this.db.prepare(`UPDATE leads SET ${sets.join(", ")} WHERE id = ?`).run(...args);
  }

  /** Back to the queue for another try (clears the last result). */
  requeue(id: string): void {
    this.db
      .prepare(
        `UPDATE leads SET status = 'queued', attempts = 0, next_attempt_at = NULL, call_id = NULL, outcome = NULL, updated_at = ?
         WHERE id = ? AND status != 'calling'`,
      )
      .run(new Date().toISOString(), id);
  }

  // ---- do not call ----

  addDnc(phoneKey: string, reason: string): void {
    this.db.prepare("INSERT OR IGNORE INTO dnc (phone_key, reason, at) VALUES (?, ?, ?)").run(phoneKey, reason.slice(0, 200), new Date().toISOString());
    // Everywhere else this number is still waiting, it is skipped.
    this.db
      .prepare("UPDATE leads SET status = 'skipped', outcome = COALESCE(outcome, 'do_not_call'), updated_at = ? WHERE phone_key = ? AND status = 'queued'")
      .run(new Date().toISOString(), phoneKey);
  }

  removeDnc(phoneKey: string): void {
    this.db.prepare("DELETE FROM dnc WHERE phone_key = ?").run(phoneKey);
  }

  dncKeys(): Set<string> {
    return new Set((this.db.prepare("SELECT phone_key FROM dnc").all() as { phone_key: string }[]).map((r) => r.phone_key));
  }

  dncList(): { phoneKey: string; reason: string; at: string }[] {
    return (this.db.prepare("SELECT phone_key, reason, at FROM dnc ORDER BY at DESC LIMIT 1000").all() as { phone_key: string; reason: string; at: string }[]).map((r) => ({ phoneKey: r.phone_key, reason: r.reason, at: r.at }));
  }

  /** Numbers already called (or being called) in any campaign, for the "already contacted" check. */
  lastCallAt(): string | undefined {
    const row = this.db.prepare("SELECT MAX(last_call_at) AS at FROM leads").get() as { at: string | null };
    return row.at ?? undefined;
  }
}

function campaign(row: CampaignRow): Campaign {
  return {
    id: row.id,
    name: row.name,
    city: row.city,
    offer: row.offer,
    status: row.status,
    deviceId: row.device_id ?? undefined,
    settings: normalizeSettings(JSON.parse(row.settings) as Partial<CampaignSettings>),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function lead(row: LeadRow): Lead {
  return {
    id: row.id,
    campaignId: row.campaign_id,
    row: row.row_no,
    name: row.name,
    phone: row.phone,
    phoneKey: row.phone_key,
    waNumber: row.wa_number ?? undefined,
    address: row.address,
    website: row.website ?? undefined,
    city: row.city,
    category: row.category,
    email: row.email,
    extra: JSON.parse(row.extra) as Record<string, string>,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at ?? undefined,
    callId: row.call_id ?? undefined,
    outcome: row.outcome ?? undefined,
    notes: row.notes,
    bestTime: row.best_time,
    contactName: row.contact_name,
    interestedIn: row.interested_in,
    linkSent: row.link_sent === 1,
    lastCallAt: row.last_call_at ?? undefined,
    durationS: row.duration_s ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
