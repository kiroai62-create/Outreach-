import type { Database } from "./db.js";
import type { Insights } from "./insights.js";
import type { TranscriptLine } from "./agent/gemini-call-agent.js";

/**
 * Patients: everyone who called or wrote on WhatsApp, matched by the last 10 digits of their
 * number, so one person's calls and chats show up together.
 */
export function patientKey(raw: string | null | undefined): string | undefined {
  const digits = (raw ?? "").split("@")[0]!.replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : undefined;
}

interface CallAgg {
  remote_number: string;
  calls: number;
  missed: number;
  answered: number;
  ai: number;
  first_at: string;
  last_at: string;
  name: string | null;
}

interface ContactLite {
  id: number;
  scope: string;
  name: string;
  phone: string | null;
  jid: string;
  msg_in: number;
  msg_out: number;
  last_message_at: string | null;
  created_at: string;
  needs_human: number;
  status: string;
  tags: string;
  notes: string;
}

export interface PatientSummary {
  key: string;
  name: string;
  number: string;
  calls: number;
  missedCalls: number;
  aiCalls: number;
  messagesIn: number;
  messagesOut: number;
  needsStaff: boolean;
  tags: string;
  topics: string[];
  firstSeen: string;
  lastSeen: string;
  lastCallAt: string | null;
  lastMessageAt: string | null;
}

const MISSED = `(c.direction = 'incoming' AND c.answered_at IS NULL AND c.state IN ('ended', 'rejected', 'failed'))`;

export class Patients {
  constructor(
    private readonly db: Database,
    private readonly insights?: Insights,
  ) {}

  list(options: { q?: string; limit?: number; offset?: number; filter?: "all" | "missed" | "waiting" | "whatsapp" | "calls" } = {}) {
    const all = this.summaries();
    const q = options.q?.trim().toLowerCase();
    const digits = q?.replace(/\D/g, "") ?? "";
    let rows = all;
    if (q) {
      rows = rows.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          (digits.length >= 3 && p.key.includes(digits.slice(-10))) ||
          p.tags.toLowerCase().includes(q),
      );
    }
    switch (options.filter) {
      case "missed": rows = rows.filter((p) => p.missedCalls > 0); break;
      case "waiting": rows = rows.filter((p) => p.needsStaff); break;
      case "whatsapp": rows = rows.filter((p) => p.messagesIn + p.messagesOut > 0); break;
      case "calls": rows = rows.filter((p) => p.calls > 0); break;
    }
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const offset = Math.max(options.offset ?? 0, 0);
    return {
      patients: rows.slice(offset, offset + limit),
      total: rows.length,
      everyone: all.length,
      withCalls: all.filter((p) => p.calls).length,
      withChats: all.filter((p) => p.messagesIn + p.messagesOut).length,
      both: all.filter((p) => p.calls && p.messagesIn + p.messagesOut).length,
    };
  }

  /** Everything about one patient: totals, topics and a timeline of calls and WhatsApp messages. */
  detail(key: string) {
    const summary = this.summaries().find((p) => p.key === key);
    if (!summary) return undefined;
    const numbers = (this.db.prepare("SELECT DISTINCT remote_number FROM calls").all() as { remote_number: string }[])
      .map((r) => r.remote_number)
      .filter((n) => patientKey(n) === key);
    const calls = numbers.length
      ? (this.db
          .prepare(
            `SELECT c.id, c.remote_number AS remoteNumber, c.direction, c.state, c.created_at AS createdAt,
               c.answered_at AS answeredAt, c.ended_at AS endedAt,
               CAST(CASE WHEN c.answered_at IS NOT NULL AND c.ended_at IS NOT NULL
                 THEN MAX(0, (julianday(c.ended_at) - julianday(c.answered_at)) * 86400) END AS INTEGER) AS seconds,
               ${MISSED} AS missed, t.lines, m.body AS message,
               EXISTS (SELECT 1 FROM whatsapp_sends s WHERE s.call_id = c.id AND s.ok = 1) AS booking
             FROM calls c LEFT JOIN transcripts t ON t.call_id = c.id LEFT JOIN messages m ON m.call_id = c.id
             WHERE c.remote_number IN (${numbers.map(() => "?").join(",")})
             ORDER BY c.created_at DESC LIMIT 300`,
          )
          .all(...numbers) as Record<string, unknown>[])
      : [];
    const contacts = this.contacts().filter((c) => patientKey(c.phone ?? c.jid) === key);
    const callTopics = this.insights?.forCalls(calls.map((c) => c.id as string));
    const timeline: Record<string, unknown>[] = calls.map((c) => ({
      type: "call",
      at: c.createdAt,
      id: c.id,
      direction: c.direction,
      state: c.state,
      answered: Boolean(c.answeredAt),
      missed: c.missed === 1,
      seconds: c.seconds,
      booking: c.booking === 1,
      transcript: c.lines ? (JSON.parse(c.lines as string) as TranscriptLine[]) : [],
      message: c.message ? JSON.parse(c.message as string) : null,
      topics: callTopics?.get(c.id as string) ?? [],
    }));
    for (const contact of contacts) {
      const rows = this.db
        .prepare("SELECT id, direction, source, status, body, sent_by, created_at FROM wa_messages WHERE contact_id = ? ORDER BY id DESC LIMIT 500")
        .all(contact.id) as { id: number; direction: string; source: string; status: string; body: string; sent_by: string | null; created_at: string }[];
      for (const m of rows) {
        timeline.push({ type: "whatsapp", at: m.created_at, id: m.id, contactId: contact.id, direction: m.direction, source: m.source, status: m.status, body: m.body, sentBy: m.sent_by });
      }
    }
    timeline.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return {
      patient: summary,
      numbers: [...new Set([...numbers, ...contacts.map((c) => c.phone ?? c.jid.split("@")[0]!)])],
      chats: contacts.map((c) => ({ id: c.id, name: c.name, phone: c.phone, status: c.status, needsStaff: c.needs_human === 1, tags: c.tags, notes: c.notes })),
      bookingLinks: timeline.filter((t) => t.type === "call" && t.booking).length,
      timeline: timeline.slice(0, 800),
    };
  }

  private contacts(): ContactLite[] {
    return this.db
      .prepare("SELECT id, scope, name, phone, jid, msg_in, msg_out, last_message_at, created_at, needs_human, status, tags, notes FROM wa_contacts")
      .all() as unknown as ContactLite[];
  }

  private summaries(): PatientSummary[] {
    const byKey = new Map<string, PatientSummary>();
    const get = (key: string, number: string, at: string) => {
      let p = byKey.get(key);
      if (!p) {
        p = { key, name: "", number, calls: 0, missedCalls: 0, aiCalls: 0, messagesIn: 0, messagesOut: 0, needsStaff: false, tags: "", topics: [], firstSeen: at, lastSeen: at, lastCallAt: null, lastMessageAt: null };
        byKey.set(key, p);
      }
      return p;
    };
    const calls = this.db
      .prepare(
        `SELECT c.remote_number, COUNT(*) AS calls, SUM(${MISSED}) AS missed, SUM(c.answered_at IS NOT NULL) AS answered,
           SUM(EXISTS (SELECT 1 FROM transcripts t WHERE t.call_id = c.id)) AS ai,
           MIN(c.created_at) AS first_at, MAX(c.created_at) AS last_at,
           MAX(json_extract(m.body, '$.callerName')) AS name
         FROM calls c LEFT JOIN messages m ON m.call_id = c.id
         GROUP BY c.remote_number`,
      )
      .all() as unknown as CallAgg[];
    for (const c of calls) {
      const key = patientKey(c.remote_number);
      if (!key) continue;
      const p = get(key, c.remote_number, c.first_at);
      p.calls += c.calls;
      p.missedCalls += c.missed ?? 0;
      p.aiCalls += c.ai ?? 0;
      if (!p.name && c.name) p.name = c.name;
      if (c.first_at < p.firstSeen) p.firstSeen = c.first_at;
      if (c.last_at > p.lastSeen) p.lastSeen = c.last_at;
      if (!p.lastCallAt || c.last_at > p.lastCallAt) p.lastCallAt = c.last_at;
    }
    for (const c of this.contacts()) {
      const key = patientKey(c.phone ?? c.jid);
      if (!key) continue;
      const p = get(key, c.phone ? `+${c.phone}` : c.jid.split("@")[0]!, c.created_at);
      if (c.name) p.name = c.name;
      p.messagesIn += c.msg_in;
      p.messagesOut += c.msg_out;
      p.needsStaff ||= c.needs_human === 1 && c.status === "open";
      if (c.tags) p.tags = [p.tags, c.tags].filter(Boolean).join(", ");
      if (c.created_at < p.firstSeen) p.firstSeen = c.created_at;
      const last = c.last_message_at ?? c.created_at;
      if (last > p.lastSeen) p.lastSeen = last;
      if (c.last_message_at && (!p.lastMessageAt || c.last_message_at > p.lastMessageAt)) p.lastMessageAt = c.last_message_at;
      if (c.phone) p.number = `+${c.phone}`;
    }
    const topics = this.db.prepare("SELECT kind, ref, phone, topics FROM topics").all() as { kind: string; ref: string; phone: string | null; topics: string }[];
    const contactKey = new Map(this.contacts().map((c) => [c.id, patientKey(c.phone ?? c.jid)]));
    for (const t of topics) {
      const key = t.kind === "chat" ? contactKey.get(Number(t.ref.split(":")[0])) : patientKey(t.phone);
      const p = key ? byKey.get(key) : undefined;
      if (!p) continue;
      for (const id of JSON.parse(t.topics) as string[]) if (id !== "other" && !p.topics.includes(id)) p.topics.push(id);
    }
    return [...byKey.values()].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
  }
}
