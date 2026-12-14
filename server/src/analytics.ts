import type { Database } from "./db.js";
import { topicLabel, type Insights } from "./insights.js";

/**
 * Call analytics for the console dashboard: totals, daily and hourly charts, per-client and
 * per-phone breakdowns, and the call list. Days and hours are counted in the viewer's time zone.
 *
 * Definitions:
 * - answered: the call connected (answered_at is set).
 * - missed: an incoming call that ended without connecting.
 * - AI handled: the AI assistant spoke on the call (a transcript was saved).
 * - booking links: WhatsApp messages the receptionist sent (failed attempts counted apart).
 */
export interface AnalyticsQuery {
  days: number;
  /** "all", "none" (phones without a client) or a client id. */
  clientId: string;
  /** Viewer's offset from UTC in minutes, e.g. 330 for India. */
  tzOffset: number;
}

interface Totals {
  calls: number;
  incoming: number;
  outgoing: number;
  answered: number;
  missed: number;
  aiHandled: number;
  uniqueCallers: number;
  talkSeconds: number;
  avgSeconds: number;
  messages: number;
  bookingLinks: number;
  bookingFailed: number;
}

const DAY_MS = 86_400_000;

/** Which calls the call list shows. */
export type CallFilter = "all" | "incoming" | "outgoing" | "answered" | "missed" | "ai" | "booking" | "message";

export interface CallSearch extends AnalyticsQuery {
  /** Number (any part of it) or words from the transcript or the message for staff. */
  q?: string;
  filter?: CallFilter;
  page?: number;
  limit?: number;
}

const FILTERS: Record<CallFilter, string> = {
  all: "",
  incoming: " AND c.direction = 'incoming'",
  outgoing: " AND c.direction = 'outgoing'",
  answered: " AND c.answered_at IS NOT NULL",
  missed: ` AND MISSED_SQL`,
  ai: " AND t.call_id IS NOT NULL",
  booking: " AND EXISTS (SELECT 1 FROM whatsapp_sends s WHERE s.call_id = c.id AND s.ok = 1)",
  message: " AND m.call_id IS NOT NULL",
};

export class Analytics {
  constructor(
    private readonly db: Database,
    private readonly insights?: Insights,
  ) {}

  /** Start of the period (viewer's midnight, `days - 1` days ago), the previous period and now. */
  private range(q: AnalyticsQuery) {
    const now = Date.now();
    const offsetMs = q.tzOffset * 60_000;
    const startOfToday = Math.floor((now + offsetMs) / DAY_MS) * DAY_MS - offsetMs;
    return {
      now,
      offsetMs,
      startOfToday,
      since: new Date(startOfToday - (q.days - 1) * DAY_MS).toISOString(),
      prevSince: new Date(startOfToday - (2 * q.days - 1) * DAY_MS).toISOString(),
      until: new Date(now + 60_000).toISOString(),
      shift: `${q.tzOffset >= 0 ? "+" : ""}${q.tzOffset} minutes`,
    };
  }

  report(q: AnalyticsQuery) {
    const { offsetMs, startOfToday, since, prevSince, until, shift } = this.range(q);
    const scope = waScope(q.clientId);

    return {
      range: { days: q.days, since, until, tzOffset: q.tzOffset },
      totals: this.totals(q.clientId, since, until),
      previous: this.totals(q.clientId, prevSince, since),
      daily: this.daily(q.clientId, since, until, shift, startOfToday, q.days, offsetMs),
      hourly: this.hourly(q.clientId, since, until, shift),
      byClient: this.byClient(since, until),
      phones: this.phones(q.clientId, since, new Date(startOfToday).toISOString()),
      calls: this.calls(q.clientId, since, until),
      whatsapp: {
        totals: this.waTotals(scope, since, until),
        previous: this.waTotals(scope, prevSince, since),
        daily: this.waDaily(scope, since, until, shift, startOfToday, q.days, offsetMs),
        waitingNow: this.waWaiting(scope),
      },
      topics: this.insights?.report(since, until, scope) ?? null,
    };
  }

  // ---- WhatsApp ----

  private waTotals(scope: string | undefined, since: string, until: string) {
    const w = scope ? " AND scope = ?" : "";
    const p = scope ? [scope] : [];
    const r = this.db
      .prepare(
        `SELECT SUM(direction = 'in') AS received,
           SUM(direction = 'out' AND source = 'ai' AND status = 'sent') AS aiReplies,
           SUM(direction = 'out' AND source IN ('staff', 'phone') AND status = 'sent') AS staffReplies,
           SUM(direction = 'out' AND source = 'fallback' AND status = 'sent') AS fallbacks,
           SUM(status = 'failed') AS failed,
           AVG(CASE WHEN source = 'ai' THEN latency_ms END) AS avgReplyMs,
           SUM(COALESCE(tokens, 0)) AS tokens,
           COUNT(DISTINCT contact_id) AS chats,
           COUNT(DISTINCT CASE WHEN direction = 'in' THEN contact_id END) AS patients
         FROM wa_messages WHERE created_at >= ? AND created_at < ?${w}`,
      )
      .get(since, until, ...p) as Record<string, number | null>;
    const fresh = this.db
      .prepare(`SELECT COUNT(*) AS n FROM wa_contacts WHERE created_at >= ? AND created_at < ?${w}`)
      .get(since, until, ...p) as { n: number };
    const n = (v: number | null | undefined) => Math.round(Number(v ?? 0));
    return {
      received: n(r.received),
      aiReplies: n(r.aiReplies),
      staffReplies: n(r.staffReplies),
      fallbacks: n(r.fallbacks),
      failed: n(r.failed),
      avgReplyMs: r.avgReplyMs ? n(r.avgReplyMs) : null,
      tokens: n(r.tokens),
      chats: n(r.chats),
      patients: n(r.patients),
      newContacts: n(fresh.n),
    };
  }

  private waDaily(scope: string | undefined, since: string, until: string, shift: string, startOfToday: number, days: number, offsetMs: number) {
    const rows = this.db
      .prepare(
        `SELECT date(created_at, ?) AS day, SUM(direction = 'in') AS received,
           SUM(direction = 'out' AND source = 'ai' AND status = 'sent') AS aiReplies,
           SUM(direction = 'out' AND source IN ('staff', 'phone') AND status = 'sent') AS staffReplies
         FROM wa_messages WHERE created_at >= ? AND created_at < ?${scope ? " AND scope = ?" : ""} GROUP BY day`,
      )
      .all(shift, since, until, ...(scope ? [scope] : [])) as { day: string; received: number; aiReplies: number; staffReplies: number }[];
    const byDay = new Map(rows.map((r) => [r.day, r]));
    const out = [];
    for (let i = days - 1; i >= 0; i--) {
      const day = new Date(startOfToday - i * DAY_MS + offsetMs).toISOString().slice(0, 10);
      const r = byDay.get(day);
      out.push({ day, received: r?.received ?? 0, aiReplies: r?.aiReplies ?? 0, staffReplies: r?.staffReplies ?? 0 });
    }
    return out;
  }

  private waWaiting(scope: string | undefined): number {
    const r = this.db
      .prepare(`SELECT COUNT(*) AS n FROM wa_contacts WHERE needs_human = 1 AND status = 'open'${scope ? " AND scope = ?" : ""}`)
      .get(...(scope ? [scope] : [])) as { n: number };
    return r.n;
  }

  // ---- call list: every call of the period, searchable, page by page ----

  searchCalls(q: CallSearch) {
    const { since, until } = this.range(q);
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const page = Math.max(q.page ?? 1, 1);
    const { sql, params } = this.callConditions(q, since, until);
    const total = (this.db.prepare(`SELECT COUNT(*) AS n ${CALL_FROM} WHERE ${sql}`).get(...params) as { n: number }).n;
    const rows = this.db
      .prepare(`SELECT ${CALL_COLUMNS} ${CALL_FROM} WHERE ${sql} ORDER BY c.created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, (page - 1) * limit)
      .map(callRow);
    const topics = this.insights?.forCalls(rows.map((r) => r.id as string));
    return {
      calls: rows.map((r) => ({ ...r, topics: topics?.get(r.id as string) ?? [] })),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
      limit,
    };
  }

  private callConditions(q: CallSearch, since: string, until: string): { sql: string; params: (string | number)[] } {
    let sql = "c.created_at >= ? AND c.created_at < ?";
    const params: (string | number)[] = [since, until];
    const w = this.where(q.clientId);
    sql += w.sql;
    params.push(...w.params);
    sql += (FILTERS[q.filter ?? "all"] ?? "").replace("MISSED_SQL", MISSED);
    const text = q.q?.trim();
    if (text) {
      const like = `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      const digits = text.replace(/\D/g, "");
      const parts = ["t.lines LIKE ? ESCAPE '\\'", "m.body LIKE ? ESCAPE '\\'"];
      params.push(like, like);
      if (digits.length >= 3) {
        parts.unshift("replace(replace(replace(c.remote_number, '+', ''), ' ', ''), '-', '') LIKE ?");
        params.splice(params.length - 2, 0, `%${digits}%`);
      }
      sql += ` AND (${parts.join(" OR ")})`;
    }
    return { sql, params };
  }

  // ---- CSV exports: everything in the period, not just what the screen shows ----

  callsCsv(q: CallSearch): string {
    const { since, until } = this.range(q);
    const { sql, params } = this.callConditions(q, since, until);
    const rows = this.db
      .prepare(`SELECT ${CALL_COLUMNS}, t.lines AS lines ${CALL_FROM} WHERE ${sql} ORDER BY c.created_at DESC`)
      .all(...params) as Record<string, unknown>[];
    const topics = this.insights?.forCalls(rows.map((r) => r.id as string));
    const out = [["Local time", "Direction", "Number", "Caller name", "Result", "Seconds", "AI answered", "Booking link sent", "Message for staff", "Urgency", "Callback number", "Topics", "Transcript", "Call id", "Phone"]];
    for (const raw of rows) {
      const r = callRow(raw);
      const lines = raw.lines ? (JSON.parse(raw.lines as string) as { role: string; text: string }[]) : [];
      out.push([
        localTime(r.createdAt as string, q.tzOffset),
        r.direction as string,
        r.remoteNumber as string,
        text(r.callerName),
        r.missed ? "missed" : r.answeredAt ? "answered" : String(r.state),
        String(r.seconds ?? ""),
        r.ai ? "yes" : "no",
        r.booking ? "yes" : "no",
        text(r.reason),
        String(r.urgency ?? ""),
        String(r.callbackNumber ?? ""),
        (topics?.get(r.id as string) ?? []).map(topicLabel).join("; "),
        text(lines.map((l) => `${l.role === "caller" ? "Patient" : "AI"}: ${l.text}`).join("\n")),
        r.id as string,
        r.deviceId as string,
      ]);
    }
    return toCsv(out);
  }

  whatsappCsv(q: AnalyticsQuery): string {
    const { since, until } = this.range(q);
    const scope = waScope(q.clientId);
    const rows = this.db
      .prepare(
        `SELECT m.created_at, m.direction, m.source, m.status, m.body, m.provider, m.latency_ms, m.sent_by, m.error,
           c.name, c.phone, c.jid, c.tags, c.notes
         FROM wa_messages m JOIN wa_contacts c ON c.id = m.contact_id
         WHERE m.created_at >= ? AND m.created_at < ?${scope ? " AND m.scope = ?" : ""}
         ORDER BY c.id, m.id`,
      )
      .all(since, until, ...(scope ? [scope] : [])) as Record<string, string | number | null>[];
    const out = [["Local time", "Patient name", "WhatsApp number", "Direction", "From", "Status", "Message", "AI provider", "Reply time (ms)", "Sent by", "Error", "Tags", "Notes"]];
    for (const r of rows) {
      out.push([
        localTime(String(r.created_at), q.tzOffset),
        text(r.name),
        String(r.phone ?? String(r.jid ?? "").split("@")[0]),
        r.direction === "in" ? "received" : "sent",
        r.direction === "in" ? "patient" : String(r.source),
        String(r.status),
        text(r.body),
        String(r.provider ?? ""),
        String(r.latency_ms ?? ""),
        text(r.sent_by),
        text(r.error),
        text(r.tags),
        text(r.notes),
      ]);
    }
    return toCsv(out);
  }

  private where(clientId: string, alias = "c"): { sql: string; params: string[] } {
    if (clientId === "all") return { sql: "", params: [] };
    if (clientId === "none") return { sql: ` AND ${alias}.client_id IS NULL`, params: [] };
    return { sql: ` AND ${alias}.client_id = ?`, params: [clientId] };
  }

  private totals(clientId: string, since: string, until: string): Totals {
    const w = this.where(clientId);
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS calls,
           SUM(c.direction = 'incoming') AS incoming,
           SUM(c.direction = 'outgoing') AS outgoing,
           SUM(c.answered_at IS NOT NULL) AS answered,
           SUM(${MISSED}) AS missed,
           SUM(EXISTS (SELECT 1 FROM transcripts t WHERE t.call_id = c.id)) AS aiHandled,
           COUNT(DISTINCT CASE WHEN c.direction = 'incoming' AND c.remote_number != 'unknown' THEN c.remote_number END) AS uniqueCallers,
           SUM(${DURATION}) AS talkSeconds,
           AVG(${DURATION}) AS avgSeconds,
           SUM(EXISTS (SELECT 1 FROM messages m WHERE m.call_id = c.id)) AS messages
         FROM calls c WHERE c.created_at >= ? AND c.created_at < ?${w.sql}`,
      )
      .get(since, until, ...w.params) as Record<string, number | null>;
    const sw = this.where(clientId, "s");
    const sends = this.db
      .prepare(
        `SELECT SUM(s.ok = 1) AS ok, SUM(s.ok = 0) AS failed FROM whatsapp_sends s
         WHERE s.at >= ? AND s.at < ?${sw.sql}`,
      )
      .get(since, until, ...sw.params) as { ok: number | null; failed: number | null };
    const n = (v: number | null | undefined) => Math.round(Number(v ?? 0));
    return {
      calls: n(row.calls),
      incoming: n(row.incoming),
      outgoing: n(row.outgoing),
      answered: n(row.answered),
      missed: n(row.missed),
      aiHandled: n(row.aiHandled),
      uniqueCallers: n(row.uniqueCallers),
      talkSeconds: n(row.talkSeconds),
      avgSeconds: n(row.avgSeconds),
      messages: n(row.messages),
      bookingLinks: n(sends.ok),
      bookingFailed: n(sends.failed),
    };
  }

  private daily(clientId: string, since: string, until: string, shift: string, startOfToday: number, days: number, offsetMs: number) {
    const w = this.where(clientId);
    const rows = this.db
      .prepare(
        `SELECT date(c.created_at, ?) AS day, COUNT(*) AS calls,
           SUM(c.answered_at IS NOT NULL) AS answered, SUM(${MISSED}) AS missed
         FROM calls c WHERE c.created_at >= ? AND c.created_at < ?${w.sql} GROUP BY day`,
      )
      .all(shift, since, until, ...w.params) as { day: string; calls: number; answered: number; missed: number }[];
    const sw = this.where(clientId, "s");
    const sends = this.db
      .prepare(
        `SELECT date(s.at, ?) AS day, COUNT(*) AS n FROM whatsapp_sends s
         WHERE s.ok = 1 AND s.at >= ? AND s.at < ?${sw.sql} GROUP BY day`,
      )
      .all(shift, since, until, ...sw.params) as { day: string; n: number }[];
    const byDay = new Map(rows.map((r) => [r.day, r]));
    const sendsByDay = new Map(sends.map((r) => [r.day, r.n]));
    const out = [];
    for (let i = days - 1; i >= 0; i--) {
      const day = new Date(startOfToday - i * DAY_MS + offsetMs).toISOString().slice(0, 10);
      const r = byDay.get(day);
      out.push({ day, calls: r?.calls ?? 0, answered: r?.answered ?? 0, missed: r?.missed ?? 0, bookingLinks: sendsByDay.get(day) ?? 0 });
    }
    return out;
  }

  private hourly(clientId: string, since: string, until: string, shift: string) {
    const w = this.where(clientId);
    const rows = this.db
      .prepare(
        `SELECT CAST(strftime('%H', c.created_at, ?) AS INTEGER) AS hour, COUNT(*) AS calls
         FROM calls c WHERE c.created_at >= ? AND c.created_at < ?${w.sql} GROUP BY hour`,
      )
      .all(shift, since, until, ...w.params) as { hour: number; calls: number }[];
    const counts = Array.from({ length: 24 }, () => 0);
    for (const r of rows) counts[r.hour] = r.calls;
    return counts;
  }

  private byClient(since: string, until: string) {
    const rows = this.db
      .prepare(
        `SELECT c.client_id AS clientId, cl.name AS name, COUNT(*) AS calls,
           SUM(c.answered_at IS NOT NULL) AS answered, SUM(${MISSED}) AS missed,
           SUM(${DURATION}) AS talkSeconds,
           SUM(EXISTS (SELECT 1 FROM messages m WHERE m.call_id = c.id)) AS messages,
           (SELECT COUNT(*) FROM whatsapp_sends s WHERE s.ok = 1 AND s.at >= ? AND s.at < ?
              AND s.client_id IS c.client_id) AS bookingLinks
         FROM calls c LEFT JOIN clients cl ON cl.id = c.client_id
         WHERE c.created_at >= ? AND c.created_at < ?
         GROUP BY c.client_id ORDER BY calls DESC`,
      )
      .all(since, until, since, until) as Record<string, unknown>[];
    return rows.map((r) => ({ ...r, talkSeconds: Math.round(Number(r.talkSeconds ?? 0)) }));
  }

  private phones(clientId: string, since: string, today: string) {
    const w = this.where(clientId, "d");
    return this.db
      .prepare(
        `SELECT d.id, COUNT(c.id) AS calls, SUM(c.created_at >= ?) AS callsToday,
           SUM(${MISSED}) AS missed, MAX(c.created_at) AS lastCallAt
         FROM devices d LEFT JOIN calls c ON c.device_id = d.id AND c.created_at >= ?
         WHERE 1 = 1${w.sql} GROUP BY d.id`,
      )
      .all(today, since, ...w.params) as { id: string; calls: number; callsToday: number | null; missed: number | null; lastCallAt: string | null }[];
  }

  private calls(clientId: string, since: string, until: string) {
    const w = this.where(clientId);
    return this.db
      .prepare(
        `SELECT c.id, c.device_id AS deviceId, c.client_id AS clientId, cl.name AS clientName,
           c.remote_number AS remoteNumber, c.direction, c.state, c.created_at AS createdAt,
           c.answered_at AS answeredAt, c.ended_at AS endedAt,
           CAST(${DURATION} AS INTEGER) AS seconds,
           EXISTS (SELECT 1 FROM transcripts t WHERE t.call_id = c.id) AS ai,
           EXISTS (SELECT 1 FROM messages m WHERE m.call_id = c.id) AS message,
           EXISTS (SELECT 1 FROM whatsapp_sends s WHERE s.call_id = c.id AND s.ok = 1) AS booking,
           ${MISSED} AS missed
         FROM calls c LEFT JOIN clients cl ON cl.id = c.client_id
         WHERE c.created_at >= ? AND c.created_at < ?${w.sql}
         ORDER BY c.created_at DESC LIMIT 500`,
      )
      .all(since, until, ...w.params)
      .map((r) => {
        const row = r as Record<string, unknown>;
        return { ...row, ai: row.ai === 1, message: row.message === 1, booking: row.booking === 1, missed: row.missed === 1 };
      });
  }
}

const MISSED = `(c.direction = 'incoming' AND c.answered_at IS NULL AND c.state IN ('ended', 'rejected', 'failed'))`;
const DURATION = `CASE WHEN c.answered_at IS NOT NULL AND c.ended_at IS NOT NULL
  THEN MAX(0, (julianday(c.ended_at) - julianday(c.answered_at)) * 86400) END`;

const CALL_FROM = `FROM calls c LEFT JOIN clients cl ON cl.id = c.client_id
  LEFT JOIN transcripts t ON t.call_id = c.id LEFT JOIN messages m ON m.call_id = c.id`;
const CALL_COLUMNS = `c.id, c.device_id AS deviceId, c.client_id AS clientId, cl.name AS clientName,
  c.remote_number AS remoteNumber, c.direction, c.state, c.created_at AS createdAt,
  c.answered_at AS answeredAt, c.ended_at AS endedAt,
  CAST(${DURATION} AS INTEGER) AS seconds,
  t.call_id IS NOT NULL AS ai,
  m.call_id IS NOT NULL AS message,
  json_extract(m.body, '$.callerName') AS callerName,
  json_extract(m.body, '$.reason') AS reason,
  json_extract(m.body, '$.urgency') AS urgency,
  json_extract(m.body, '$.callbackNumber') AS callbackNumber,
  EXISTS (SELECT 1 FROM whatsapp_sends s WHERE s.call_id = c.id AND s.ok = 1) AS booking,
  ${MISSED} AS missed`;

function callRow(r: unknown): Record<string, unknown> {
  const row = { ...(r as Record<string, unknown>) };
  delete row.lines;
  return { ...row, ai: row.ai === 1, message: row.message === 1, booking: row.booking === 1, missed: row.missed === 1 };
}

/** The WhatsApp scope for a dashboard client filter ("all" = every scope). */
function waScope(clientId: string): string | undefined {
  if (clientId === "all") return undefined;
  return clientId === "none" ? "default" : clientId;
}

/** "2026-12-04 14:05" in the viewer's time zone. */
export function localTime(iso: string, tzOffset: number): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  return new Date(t + tzOffset * 60_000).toISOString().slice(0, 16).replace("T", " ");
}

/** Free text from patients: a leading =, +, - or @ would run as a formula in Excel. */
function text(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

/** CSV with a BOM so Excel shows Hindi correctly. */
export function toCsv(rows: string[][]): string {
  const cell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return "\uFEFF" + rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
