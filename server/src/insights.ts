import type { Database, SettingsStore } from "./db.js";
import type { AiRouter } from "./ai/router.js";
import type { TranscriptLine } from "./agent/gemini-call-agent.js";

/**
 * Treatment report: what each call and each WhatsApp chat-day was about (root canal, implants,
 * braces, pain, fees...). A background job labels finished calls and quiet chat-days, with the AI
 * when a chat model is set up and allowed (more accurate, a few tokens each), otherwise with
 * Hindi/Hinglish/English keywords. Labels are stored once in the `topics` table.
 */
export interface TopicDef {
  id: string;
  label: string;
  /** Lower-case words or phrases; Latin ones match whole words, Devanagari ones anywhere. */
  words: string[];
}

export const TOPICS: TopicDef[] = [
  { id: "root_canal", label: "Root canal (RCT)", words: ["root canal", "rct", "root", "canal", "nerve", "रूट", "कैनाल", "केनाल"] },
  { id: "implant", label: "Implants / missing teeth", words: ["implant", "implants", "nakli daant", "nakli dant", "naya daant", "denture", "dentures", "missing tooth", "missing teeth", "इम्प्लांट", "इंप्लांट", "नकली दा", "बत्तीसी"] },
  { id: "braces", label: "Braces / alignment", words: ["braces", "brace", "clip", "clips", "aligner", "aligners", "alignment", "tedhe", "tedha", "tedhi", "टेढ़", "टेढ", "ब्रेसेस", "ब्रेस", "क्लिप"] },
  { id: "extraction", label: "Extraction / wisdom tooth", words: ["extraction", "extract", "nikalna", "nikalwana", "nikal", "ukhad", "ukhadna", "wisdom", "akal daadh", "akal dadh", "akkal", "निकाल", "उखाड़", "उखाड", "अक्ल", "अकल"] },
  { id: "cosmetic", label: "Cosmetic / whitening / crown", words: ["whitening", "white", "safed", "peela", "peele", "yellow", "smile", "cosmetic", "crown", "cap", "polish", "stain", "chipped", "toota", "tuta", "tooti", "सफेद", "सफ़ेद", "पीला", "पीले", "कैप", "क्राउन", "टूटा", "टूटे"] },
  { id: "filling", label: "Filling / cavity", words: ["filling", "fillings", "cavity", "cavities", "keeda", "kida", "keede", "kide", "sadan", "decay", "फिलिंग", "कैविटी", "कीड़ा", "कीड़े", "कीड", "सड़न"] },
  { id: "checkup", label: "Check-up / cleaning / X-ray", words: ["checkup", "check-up", "check up", "cleaning", "clean", "safai", "scaling", "jaanch", "janch", "xray", "x-ray", "x ray", "सफाई", "जांच", "जाँच", "चेकअप", "एक्स-रे", "एक्सरे"] },
  { id: "pain", label: "Pain / swelling / emergency", words: ["pain", "dard", "dukh", "sujan", "soojan", "swelling", "bleeding", "khoon", "emergency", "toothache", "दर्द", "सूजन", "खून", "इमरजेंसी"] },
  { id: "fees", label: "Fees / cost", words: ["fee", "fees", "price", "cost", "charge", "charges", "kitna", "kitne", "paisa", "paise", "kharcha", "kharch", "rate", "rupees", "rupaye", "कितना", "कितने", "पैसे", "खर्च", "फीस", "रुपये"] },
  { id: "timings_location", label: "Timings / location", words: ["timing", "timings", "kab khul", "khula", "khulta", "open", "closed", "sunday", "address", "location", "kahan", "map", "khul", "खुल", "रविवार", "कहाँ", "कहां", "एड्रेस"] },
  { id: "appointment", label: "Appointment / booking", words: ["appointment", "booking", "book", "slot", "milna", "dikhana", "aana hai", "visit", "अपॉइंटमेंट", "अपोइंटमेंट", "बुक", "दिखाना", "मिलना"] },
  { id: "other", label: "Other", words: [] },
];

const IDS = new Set(TOPICS.map((t) => t.id));
const DEVANAGARI = /[\u0900-\u097F]/;
const MATCHERS = TOPICS.filter((t) => t.words.length).map((t) => ({
  id: t.id,
  tests: t.words.map((w) =>
    DEVANAGARI.test(w) ? (s: string) => s.includes(w) : ((re) => (s: string) => re.test(s))(new RegExp(`(^|[^a-z0-9])${escapeRe(w)}($|[^a-z0-9])`)),
  ),
}));

/** Topics found by keywords; ["other"] when nothing matches. */
export function keywordTopics(text: string): string[] {
  const s = text.toLowerCase();
  const found = MATCHERS.filter((m) => m.tests.some((t) => t(s))).map((m) => m.id);
  return found.length ? found : ["other"];
}

/** Turns a model reply like `["pain", "root_canal"]` into valid topic ids. */
export function parseTopics(reply: string): string[] | undefined {
  const match = reply.match(/\[[^\]]*\]/);
  if (!match) return undefined;
  try {
    const list = (JSON.parse(match[0]) as unknown[]).map((x) => String(x).trim().toLowerCase()).filter((x) => IDS.has(x));
    const unique = [...new Set(list)];
    if (!unique.length) return undefined;
    return unique.length > 1 ? unique.filter((x) => x !== "other") : unique;
  } catch {
    return undefined;
  }
}

const PROMPT = `You label conversations between patients and a dental clinic (32 Teeth Hospital). The text may be Hindi, Hinglish or English.
Choose every topic the patient asked about, from these ids:
${TOPICS.map((t) => `- ${t.id}: ${t.label}`).join("\n")}
Reply with only a JSON array of ids, for example ["root_canal","fees"]. Use ["other"] if none fits.`;

export interface InsightsSettings {
  /** Use the AI for labels (more accurate). Off: keywords only, no AI usage. */
  ai: boolean;
}

/** Chat-days stay open this long after the last message before they are labelled. */
const QUIET_MS = 20 * 60_000;
const BATCH = 25;

export class Insights {
  private running?: Promise<number>;

  constructor(
    private readonly db: Database,
    private readonly settingsStore: SettingsStore,
    private readonly router?: AiRouter,
  ) {}

  settings(): InsightsSettings {
    return { ai: true, ...this.settingsStore.get<Partial<InsightsSettings>>("insights") };
  }

  updateSettings(patch: Partial<InsightsSettings>): InsightsSettings {
    const next = { ...this.settings(), ...patch };
    this.settingsStore.set("insights", next);
    return next;
  }

  /** Labels what is waiting (one batch). Returns how many were labelled. */
  run(now = Date.now()): Promise<number> {
    this.running ??= this.batch(now).finally(() => (this.running = undefined));
    return this.running;
  }

  /** Calls and chat-days not labelled yet. */
  pending(now = Date.now()): number {
    const calls = this.db.prepare(`SELECT COUNT(*) AS n FROM (${PENDING_CALLS})`).get() as { n: number };
    const chats = this.db.prepare(`SELECT COUNT(*) AS n FROM (${PENDING_CHATS})`).get(new Date(now - QUIET_MS).toISOString()) as { n: number };
    return calls.n + chats.n;
  }

  private async batch(now: number): Promise<number> {
    let done = 0;
    for (const c of this.pendingCalls(BATCH)) {
      const lines = c.lines ? (JSON.parse(c.lines) as TranscriptLine[]) : [];
      const message = c.body ? (JSON.parse(c.body) as { reason?: string; callerName?: string }) : undefined;
      const said = lines.filter((l) => l.role === "caller").map((l) => l.text).join("\n");
      const text = [said, message?.reason].filter(Boolean).join("\n");
      const dialogue = lines.map((l) => `${l.role === "caller" ? "Patient" : "Receptionist"}: ${l.text}`).join("\n") + (message?.reason ? `\nMessage for staff: ${message.reason}` : "");
      const { topics, method } = await this.label(text, dialogue);
      this.save("call", c.id, "default", c.remote_number, topics, method, lines.length, c.created_at);
      done++;
    }
    for (const d of this.pendingChats(now, BATCH)) {
      const { topics, method } = await this.label(d.text, `Patient messages:\n${d.text}`);
      this.save("chat", d.ref, d.scope, d.phone, topics, method, d.n, d.first_at);
      done++;
    }
    return done;
  }

  private async label(keywordText: string, aiText: string): Promise<{ topics: string[]; method: string }> {
    if (!keywordText.trim()) return { topics: ["other"], method: "empty" };
    if (this.router && this.settings().ai && this.router.textProviders().length) {
      try {
        const reply = await this.router.chatText(
          [
            { role: "system", content: PROMPT },
            { role: "user", content: aiText.slice(0, 6000) },
          ],
          { maxTokens: 60, temperature: 0 },
        );
        const topics = parseTopics(reply.text);
        if (topics) return { topics, method: "ai" };
      } catch (error) {
        console.warn(`insights: AI label failed, using keywords: ${error instanceof Error ? error.message : error}`);
      }
    }
    return { topics: keywordTopics(keywordText), method: "keywords" };
  }

  private save(kind: string, ref: string, scope: string, phone: string | null, topics: string[], method: string, n: number, at: string) {
    this.db
      .prepare(
        `INSERT INTO topics (kind, ref, scope, phone, topics, method, n, at, classified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (kind, ref) DO UPDATE SET topics = excluded.topics, method = excluded.method, n = excluded.n, phone = excluded.phone, classified_at = excluded.classified_at`,
      )
      .run(kind, ref, scope, phone, JSON.stringify(topics), method, n, at, new Date().toISOString());
  }

  /** Finished calls that have a transcript or a taken message and no label yet. */
  private pendingCalls(limit: number) {
    return this.db
      .prepare(`${PENDING_CALLS} ORDER BY c.created_at DESC LIMIT ?`)
      .all(limit) as { id: string; remote_number: string; created_at: string; lines: string | null; body: string | null }[];
  }

  /**
   * One chat-day = a patient's incoming WhatsApp messages on one (India) day. Labelled once the
   * chat has been quiet for a while, and again if more messages arrive that day.
   */
  private pendingChats(now: number, limit: number) {
    const quietBefore = new Date(now - QUIET_MS).toISOString();
    const rows = this.db
      .prepare(`${PENDING_CHATS} ORDER BY g.last_at DESC LIMIT ?`)
      .all(quietBefore, limit) as { ref: string; scope: string; phone: string | null; n: number; first_at: string; last_at: string; text: string }[];
    return rows;
  }

  /** Topic counts for calls and chats that started in [since, until). */
  report(since: string, until: string, scope?: string) {
    const rows = this.db
      .prepare(`SELECT kind, topics, method FROM topics WHERE at >= ? AND at < ?${scope ? " AND scope = ?" : ""}`)
      .all(...[since, until, ...(scope ? [scope] : [])]) as { kind: string; topics: string; method: string }[];
    const counts = new Map(TOPICS.map((t) => [t.id, { id: t.id, label: t.label, calls: 0, chats: 0, total: 0 }]));
    let ai = 0;
    for (const r of rows) {
      if (r.method === "ai") ai++;
      for (const id of JSON.parse(r.topics) as string[]) {
        const c = counts.get(id);
        if (!c) continue;
        if (r.kind === "call") c.calls++;
        else c.chats++;
        c.total++;
      }
    }
    return {
      topics: [...counts.values()].filter((c) => c.total).sort((a, b) => b.total - a.total),
      labelled: rows.length,
      byAi: ai,
      pending: this.pending(),
      settings: this.settings(),
    };
  }

  /** Labels of these calls (call id → topic ids). */
  forCalls(ids: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    if (!ids.length) return out;
    const rows = this.db
      .prepare(`SELECT ref, topics FROM topics WHERE kind = 'call' AND ref IN (${ids.map(() => "?").join(",")})`)
      .all(...ids) as { ref: string; topics: string }[];
    for (const r of rows) out.set(r.ref, JSON.parse(r.topics) as string[]);
    return out;
  }

  /** Labels of these WhatsApp contacts' chat-days (contact id → topic ids, newest first). */
  forContacts(ids: number[]): Map<number, string[]> {
    const out = new Map<number, string[]>();
    if (!ids.length) return out;
    const rows = this.db
      .prepare(`SELECT ref, topics FROM topics WHERE kind = 'chat' AND (${ids.map(() => "ref LIKE ?").join(" OR ")}) ORDER BY at DESC`)
      .all(...ids.map((id) => `${id}:%`)) as { ref: string; topics: string }[];
    for (const r of rows) {
      const id = Number(r.ref.split(":")[0]);
      out.set(id, [...new Set([...(out.get(id) ?? []), ...(JSON.parse(r.topics) as string[])])]);
    }
    return out;
  }
}

const PENDING_CALLS = `SELECT c.id, c.remote_number, c.created_at, t.lines, m.body FROM calls c
    LEFT JOIN transcripts t ON t.call_id = c.id LEFT JOIN messages m ON m.call_id = c.id
  WHERE (t.call_id IS NOT NULL OR m.call_id IS NOT NULL) AND c.state IN ('ended', 'rejected', 'failed')
    AND NOT EXISTS (SELECT 1 FROM topics x WHERE x.kind = 'call' AND x.ref = c.id)`;

/** Chat-days are counted in India time (+5:30), the clinic's day. */
const PENDING_CHATS = `SELECT g.* FROM (
    SELECT m.contact_id || ':' || date(m.created_at, '+330 minutes') AS ref, m.scope AS scope, c.phone AS phone,
      COUNT(*) AS n, MIN(m.created_at) AS first_at, MAX(m.created_at) AS last_at,
      group_concat(m.body, char(10)) AS text
    FROM wa_messages m JOIN wa_contacts c ON c.id = m.contact_id
    WHERE m.direction = 'in'
    GROUP BY m.contact_id, date(m.created_at, '+330 minutes')
  ) g LEFT JOIN topics x ON x.kind = 'chat' AND x.ref = g.ref
  WHERE g.last_at < ? AND (x.ref IS NULL OR x.n != g.n)`;

export function topicLabel(id: string): string {
  return TOPICS.find((t) => t.id === id)?.label ?? id;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
