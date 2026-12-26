import type { SettingsStore } from "../db.js";
import type { ConfigStore } from "../config.js";
import { pcmToWav, toPhonePcm } from "./audio.js";

/**
 * AI providers and automatic failover.
 *
 * Calls are answered by Gemini Live (speech-to-speech) when it is available. Several Gemini keys
 * can be listed; when one hits its limit the next is used. When no Live key works, the call runs on
 * a "speech pipeline": speech-to-text -> chat model -> text-to-speech, each with its own ordered
 * list of providers (Groq, Cloudflare Workers AI, OpenRouter, Cerebras, Mistral, Sarvam, Gemini...).
 *
 * A provider that fails with a rate limit, quota, auth or server error is put on cooldown and the
 * next one in the list is tried, for every request. Cooldowns are kept in memory.
 */

export type ProviderKind = "live" | "llm" | "stt" | "tts";

export interface ProviderConfig {
  id: string;
  kind: ProviderKind;
  /** Preset: gemini, groq, cloudflare, openrouter, cerebras, mistral, sarvam, openai (any compatible). */
  type: string;
  label: string;
  enabled: boolean;
  apiKey: string;
  model: string;
  /** OpenAI-compatible base URL (llm/stt/tts of type openai and friends). */
  baseUrl?: string;
  /** Cloudflare account id. */
  accountId?: string;
  /** TTS voice / speaker. */
  voice?: string;
}

export interface RoutingSettings {
  /** "auto": Gemini Live first, the speech pipeline when Live is unavailable. */
  mode: "auto" | "live" | "pipeline";
  providers: ProviderConfig[];
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
  name?: string;
}

export interface ChatTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ProviderStatus {
  id: string;
  kind: ProviderKind;
  label: string;
  state: "ready" | "cooldown" | "off";
  cooldownUntil?: string;
  lastError?: string;
  lastErrorAt?: string;
  ok: number;
  failed: number;
  lastUsedAt?: string;
}

/** Presets shown in the console. Model names change often: they stay editable. */
export const PRESETS: Record<string, { kinds: ProviderKind[]; baseUrl?: string; models: Partial<Record<ProviderKind, string>>; voice?: string; signup: string }> = {
  gemini: {
    kinds: ["live", "llm", "tts"],
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    models: { live: "gemini-3.8-live", llm: "gemini-3.8-flash", tts: "gemini-3.8-flash-lite-tts" },
    voice: "Kore",
    signup: "https://aistudio.google.com/apikey",
  },
  groq: {
    kinds: ["llm", "stt", "tts"],
    baseUrl: "https://api.groq.com/openai/v1",
    models: { llm: "llama-3.3-70b-versatile", stt: "whisper-large-v3-turbo", tts: "canopylabs/orpheus-v1-english" },
    voice: "autumn",
    signup: "https://console.groq.com/keys",
  },
  cloudflare: {
    kinds: ["llm", "stt"],
    models: { llm: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", stt: "@cf/openai/whisper-large-v3-turbo" },
    signup: "https://dash.cloudflare.com/profile/api-tokens",
  },
  openrouter: {
    kinds: ["llm"],
    baseUrl: "https://openrouter.ai/api/v1",
    models: { llm: "meta-llama/llama-3.3-70b-instruct:free" },
    signup: "https://openrouter.ai/keys",
  },
  cerebras: { kinds: ["llm"], baseUrl: "https://api.cerebras.ai/v1", models: { llm: "llama-3.3-70b" }, signup: "https://cloud.cerebras.ai" },
  mistral: { kinds: ["llm", "stt"], baseUrl: "https://api.mistral.ai/v1", models: { llm: "mistral-small-latest", stt: "voxtral-mini-latest" }, signup: "https://console.mistral.ai/api-keys" },
  sarvam: {
    kinds: ["stt", "tts"],
    models: { stt: "saaras:v4", tts: "bulbul:v3" },
    voice: "priya",
    signup: "https://dashboard.sarvam.ai",
  },
  openai: { kinds: ["llm", "stt", "tts"], baseUrl: "https://api.openai.com/v1", models: { llm: "gpt-4.1-mini", stt: "whisper-1", tts: "gpt-4o-mini-tts" }, voice: "alloy", signup: "https://platform.openai.com/api-keys" },
};

const REQUEST_TIMEOUT_MS = 15_000;

class ProviderError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfterMs?: number) {
    super(message);
  }
}

export class AiRouter {
  private readonly cooldown = new Map<string, number>();
  private readonly stats = new Map<string, { ok: number; failed: number; lastError?: string; lastErrorAt?: string; lastUsedAt?: string }>();

  constructor(
    private readonly settings: SettingsStore,
    private readonly config: ConfigStore,
  ) {}

  routing(): RoutingSettings {
    const saved = this.settings.get<Partial<RoutingSettings>>("aiRouting") ?? {};
    return { mode: saved.mode ?? "auto", providers: saved.providers ?? [] };
  }

  save(next: RoutingSettings): void {
    this.settings.set("aiRouting", next);
  }

  /**
   * Enabled providers of a kind, in order. `extra` (a customer's own keys) always comes first; then
   * the Gemini key in Settings (Live only) and the platform's provider list.
   */
  list(kind: ProviderKind, extra: ProviderConfig[] = []): ProviderConfig[] {
    const mine = extra.filter((p) => p.kind === kind && p.enabled && p.apiKey);
    const own = [...mine, ...this.routing().providers.filter((p) => p.kind === kind && p.enabled && p.apiKey)];
    if (kind !== "live") return own;
    const primary = this.config.get("geminiApiKey");
    const base: ProviderConfig[] = primary
      ? [{ id: "settings-gemini", kind: "live", type: "gemini", label: "Gemini (Settings)", enabled: true, apiKey: primary, model: this.config.get("geminiModel") ?? PRESETS.gemini!.models.live! }]
      : [];
    return [...mine, ...base, ...own.slice(mine.length)];
  }

  available(kind: ProviderKind, extra: ProviderConfig[] = []): ProviderConfig[] {
    const now = Date.now();
    return this.list(kind, extra).filter((p) => (this.cooldown.get(p.id) ?? 0) <= now);
  }

  /** The speech pipeline needs at least one provider of each kind. */
  pipelineReady(extra: ProviderConfig[] = []): boolean {
    return (["llm", "stt", "tts"] as const).every((k) => this.list(k, extra).length > 0);
  }

  /** Every pipeline step has a provider that is not on cooldown. */
  pipelineAvailable(extra: ProviderConfig[] = []): boolean {
    return (["llm", "stt", "tts"] as const).every((k) => this.available(k, extra).length > 0);
  }

  anyConfigured(extra: ProviderConfig[] = []): boolean {
    return this.list("live", extra).length > 0 || this.pipelineReady(extra);
  }

  /** Records a failure and decides how long the provider sits out. */
  fail(provider: Pick<ProviderConfig, "id">, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof ProviderError ? error.status : undefined;
    const retryAfter = error instanceof ProviderError ? error.retryAfterMs : undefined;
    const lower = message.toLowerCase();
    let ms = 20_000;
    if (status === 401 || status === 403 || /api key|unauthori[sz]ed|permission/.test(lower)) ms = 10 * 60_000;
    else if (status === 429 || /quota|rate.?limit|resource.?exhausted|too many/.test(lower)) {
      ms = retryAfter ?? (/day|daily|per.?day/.test(lower) ? 60 * 60_000 : 90_000);
    }
    this.cooldown.set(provider.id, Date.now() + ms);
    const s = this.stat(provider.id);
    s.failed++;
    s.lastError = message.slice(0, 300);
    s.lastErrorAt = new Date().toISOString();
    console.warn(`AI provider ${provider.id} failed (${message.slice(0, 120)}); cooling down ${Math.round(ms / 1000)} s`);
  }

  succeed(provider: Pick<ProviderConfig, "id">): void {
    const s = this.stat(provider.id);
    s.ok++;
    s.lastUsedAt = new Date().toISOString();
  }

  status(): ProviderStatus[] {
    const all = [...this.list("live"), ...(["llm", "stt", "tts"] as const).flatMap((k) => this.list(k))];
    const disabled = this.routing().providers.filter((p) => !p.enabled || !p.apiKey);
    return this.statusOf([...all, ...disabled]);
  }

  /** Health of any list of providers (e.g. a customer's own keys). */
  statusOf(providers: ProviderConfig[]): ProviderStatus[] {
    const now = Date.now();
    return providers.map((p) => {
      const until = this.cooldown.get(p.id) ?? 0;
      const s = this.stats.get(p.id);
      return {
        id: p.id,
        kind: p.kind,
        label: p.label,
        state: !p.enabled || !p.apiKey ? "off" : until > now ? "cooldown" : "ready",
        ...(until > now ? { cooldownUntil: new Date(until).toISOString() } : {}),
        ok: s?.ok ?? 0,
        failed: s?.failed ?? 0,
        lastError: s?.lastError,
        lastErrorAt: s?.lastErrorAt,
        lastUsedAt: s?.lastUsedAt,
      };
    });
  }

  /** True while a provider (or a customer's own key, by id) is sitting out after a failure. */
  isCoolingDown(id: string): boolean {
    return (this.cooldown.get(id) ?? 0) > Date.now();
  }

  resetCooldowns(): void {
    this.cooldown.clear();
  }

  // ---- requests with failover ----

  async chat(messages: ChatMessage[], tools: ChatTool[], extra: ProviderConfig[] = []): Promise<{ message: ChatMessage; provider: string }> {
    return this.each("llm", extra, async (p) => {
      const body: Record<string, unknown> = { model: p.model, messages, temperature: 0.4, max_tokens: 300 };
      if (tools.length) Object.assign(body, { tools, tool_choice: "auto" });
      const json = (await this.json(`${this.openAiBase(p)}/chat/completions`, p, body)) as {
        choices?: { message?: ChatMessage }[];
      };
      const message = json.choices?.[0]?.message;
      if (!message) throw new ProviderError("empty reply");
      return { message: { role: "assistant", content: message.content ?? null, tool_calls: message.tool_calls }, provider: p.label };
    });
  }

  /**
   * Plain text reply for chat channels (WhatsApp). Tries, in order: the caller's own providers
   * (e.g. a customer's Gemini key), the chat models in the provider list, then the Gemini key in
   * Settings. Every provider fails over to the next like calls do.
   */
  async chatText(
    messages: ChatMessage[],
    options: { extra?: ProviderConfig[]; maxTokens?: number; temperature?: number } = {},
  ): Promise<{ text: string; provider: string; tokens?: number }> {
    const order = this.textProviders(options.extra ?? []);
    if (!order.length) throw new Error("no chat model configured (add Gemini, Groq or Cloudflare in AI providers)");
    const now = Date.now();
    const ready = order.filter((p) => (this.cooldown.get(p.id) ?? 0) <= now);
    let last: unknown;
    for (const p of ready.length ? ready : order) {
      try {
        const body = { model: p.model, messages, temperature: options.temperature ?? 0.5, max_tokens: options.maxTokens ?? 500 };
        const json = (await this.json(`${this.openAiBase(p)}/chat/completions`, p, body)) as {
          choices?: { message?: { content?: string | null } }[];
          usage?: { total_tokens?: number };
        };
        const text = json.choices?.[0]?.message?.content?.trim();
        if (!text) throw new ProviderError(`${p.label}: empty reply`);
        this.succeed(p);
        return { text, provider: p.label, tokens: json.usage?.total_tokens };
      } catch (error) {
        last = error;
        this.fail(p, error);
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  /**
   * Reads a photo, PDF, voice note or short video a customer sent and returns plain text the chat
   * model can answer from (a description, the text in it, or a transcript). Needs a Gemini key;
   * resolves to undefined when none is set up or every Gemini key fails.
   */
  async describeMedia(
    media: { data: Buffer; mimeType: string; kind: string; caption?: string; fileName?: string },
    options: { extra?: ProviderConfig[]; business?: string } = {},
  ): Promise<string | undefined> {
    const gemini = this.textProviders(options.extra ?? []).filter((p) => p.type === "gemini");
    if (!gemini.length) return undefined;
    const now = Date.now();
    const ready = gemini.filter((p) => (this.cooldown.get(p.id) ?? 0) <= now);
    const instruction = [
      `A customer sent this ${media.kind} on WhatsApp to ${options.business || "a business"}.`,
      media.fileName ? `File name: ${media.fileName}.` : "",
      media.caption ? `Their message with it: "${media.caption}".` : "",
      media.kind === "voice message"
        ? "Write down exactly what they say, in the language and script they speak (Hindi in Devanagari, Hinglish in Latin letters, English). Nothing else."
        : "Describe what it shows in a few plain sentences so a support assistant can reply: what it is, the important text, numbers, names or errors in it, and what the customer probably wants. At most 120 words. No markdown.",
    ]
      .filter(Boolean)
      .join(" ");
    for (const p of ready.length ? ready : gemini) {
      try {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(p.model)}:generateContent`,
          {
            method: "POST",
            headers: { "content-type": "application/json", "x-goog-api-key": p.apiKey },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ inlineData: { mimeType: media.mimeType, data: media.data.toString("base64") } }, { text: instruction }] }],
              generationConfig: { temperature: 0.2, maxOutputTokens: 400 },
            }),
            signal: AbortSignal.timeout(30_000),
          },
        );
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw new ProviderError(`${p.label}: HTTP ${response.status} ${text.slice(0, 200)}`, response.status);
        }
        const json = (await response.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
        const text = json.candidates?.[0]?.content?.parts?.map((x) => x.text ?? "").join("").trim();
        if (!text) throw new ProviderError(`${p.label}: empty reply`);
        this.succeed(p);
        return text.slice(0, 1500);
      } catch (error) {
        this.fail(p, error);
      }
    }
    return undefined;
  }

  /** Chat-capable providers for text replies (see chatText). */
  textProviders(extra: ProviderConfig[] = []): ProviderConfig[] {
    const own = this.list("llm");
    const key = this.config.get("geminiApiKey");
    const settingsGemini: ProviderConfig[] =
      key && !own.some((p) => p.type === "gemini" && p.apiKey === key)
        ? [{ id: "settings-gemini-llm", kind: "llm", type: "gemini", label: "Gemini (Settings)", enabled: true, apiKey: key, model: PRESETS.gemini!.models.llm! }]
        : [];
    // A customer's Gemini Live key also answers chat (same key, chat model).
    const mine = extra
      .filter((p) => p.enabled && p.apiKey && (p.kind === "llm" || (p.kind === "live" && p.type === "gemini")))
      .map((p) => (p.kind === "live" ? { ...p, id: `${p.id}:chat`, kind: "llm" as const, model: PRESETS.gemini!.models.llm! } : p))
      .filter((p, i, all) => all.findIndex((x) => x.type === p.type && x.apiKey === p.apiKey) === i);
    return [...mine, ...own, ...settingsGemini];
  }

  /** Sends one short request to a saved provider so the console can show whether its key works. */
  async test(id: string): Promise<{ ok: boolean; ms: number; reply?: string; error?: string }> {
    const p = this.routing().providers.find((x) => x.id === id);
    if (!p) throw new Error("provider not found");
    return this.testProvider(p);
  }

  /** One short request with this provider's key (works for platform and customer providers). */
  async testProvider(p: ProviderConfig): Promise<{ ok: boolean; ms: number; reply?: string; error?: string }> {
    if (!p.apiKey) return { ok: false, ms: 0, error: "no API key saved" };
    const started = Date.now();
    try {
      if (p.kind === "llm" || p.kind === "live") {
        const model = p.kind === "live" ? PRESETS.gemini!.models.llm! : p.model;
        const json = (await this.json(`${this.openAiBase({ ...p, kind: "llm" })}/chat/completions`, { ...p, kind: "llm" }, {
          model,
          messages: [{ role: "user", content: "Reply with the single word: ok" }],
          max_tokens: 5,
        })) as { choices?: { message?: { content?: string } }[] };
        return { ok: true, ms: Date.now() - started, reply: json.choices?.[0]?.message?.content?.trim() ?? "" };
      }
      if (p.kind === "tts") {
        const pcm = await this.synthesize(p, "Namaste");
        return { ok: pcm.length > 0, ms: Date.now() - started, reply: `${Math.round(pcm.length / 32)} ms of audio` };
      }
      return { ok: true, ms: Date.now() - started, reply: "Key saved. Speech-to-text is checked on the next call." };
    } catch (error) {
      return { ok: false, ms: Date.now() - started, error: error instanceof Error ? error.message.slice(0, 300) : String(error) };
    }
  }

  /** 16 kHz PCM -> text. */
  async transcribe(pcm: Buffer, extra: ProviderConfig[] = []): Promise<string> {
    const wav = pcmToWav(pcm);
    return this.each("stt", extra, async (p) => {
      if (p.type === "cloudflare") {
        const json = (await this.json(
          `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(p.accountId ?? "")}/ai/run/${p.model}`,
          p,
          { audio: wav.toString("base64") },
        )) as { result?: { text?: string } };
        return json.result?.text?.trim() ?? "";
      }
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "speech.wav");
      form.append("model", p.model);
      if (p.type === "sarvam") {
        form.append("mode", "transcribe");
        const json = (await this.request("https://api.sarvam.ai/speech-to-text", p, form)) as { transcript?: string };
        return json.transcript?.trim() ?? "";
      }
      form.append("response_format", "json");
      const json = (await this.request(`${this.openAiBase(p)}/audio/transcriptions`, p, form)) as { text?: string };
      return json.text?.trim() ?? "";
    });
  }

  /**
   * For phrases recorded in advance: the text-to-speech list, or else Gemini TTS with the Gemini key
   * from Settings (so a setup with only a Gemini key still gets its "please call later" audio).
   */
  async speakAny(text: string): Promise<Buffer> {
    if (this.list("tts").length) return this.speak(text);
    const key = this.config.get("geminiApiKey");
    if (!key) throw new Error("no text-to-speech provider and no Gemini key");
    const p: ProviderConfig = { id: "settings-gemini-tts", kind: "tts", type: "gemini", label: "Gemini TTS (Settings key)", enabled: true, apiKey: key, model: PRESETS.gemini!.models.tts!, voice: "Kore" };
    return this.synthesize(p, text);
  }

  /** Text -> 16 kHz PCM. */
  async speak(text: string, extra: ProviderConfig[] = []): Promise<Buffer> {
    return this.each("tts", extra, (p) => this.synthesize(p, text));
  }

  private async synthesize(p: ProviderConfig, text: string): Promise<Buffer> {
    const devanagari = /[\u0900-\u097F]/.test(text);
    {
      if (p.type === "sarvam") {
        const json = (await this.json("https://api.sarvam.ai/text-to-speech", p, {
          text: text.slice(0, 2400),
          language_code: devanagari ? "hi-IN" : "en-IN",
          model: p.model,
          ...(p.voice ? { speaker: p.voice } : {}),
          speech_sample_rate: 16000,
        })) as { audios?: string[] };
        if (!json.audios?.length) throw new ProviderError("no audio");
        return toPhonePcm(Buffer.concat(json.audios.map((a) => Buffer.from(a, "base64"))));
      }
      if (p.type === "gemini") {
        const json = (await this.json(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(p.model)}:generateContent`,
          p,
          {
            contents: [{ parts: [{ text }] }],
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: p.voice || "Kore" } } },
            },
          },
        )) as { candidates?: { content?: { parts?: { inlineData?: { data?: string; mimeType?: string } }[] } }[] };
        const part = json.candidates?.[0]?.content?.parts?.find((x) => x.inlineData?.data)?.inlineData;
        if (!part?.data) throw new ProviderError("no audio");
        const rate = Number(/rate=(\d+)/.exec(part.mimeType ?? "")?.[1] ?? 24000);
        return toPhonePcm(Buffer.from(part.data, "base64"), rate);
      }
      const audio = await this.binary(`${this.openAiBase(p)}/audio/speech`, p, {
        model: p.model,
        input: text,
        voice: p.voice || "alloy",
        response_format: "wav",
      });
      return toPhonePcm(audio);
    }
  }

  // ---- internals ----

  private async each<T>(kind: Exclude<ProviderKind, "live">, extra: ProviderConfig[], run: (p: ProviderConfig) => Promise<T>): Promise<T> {
    const candidates = this.available(kind, extra);
    // Everything on cooldown: try the configured ones anyway rather than leave the caller in silence.
    const order = candidates.length ? candidates : this.list(kind, extra);
    if (!order.length) throw new Error(`no ${kind} provider configured`);
    let last: unknown;
    for (const p of order) {
      try {
        const result = await run(p);
        this.succeed(p);
        return result;
      } catch (error) {
        last = error;
        this.fail(p, error);
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  private openAiBase(p: ProviderConfig): string {
    if (p.type === "cloudflare") return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(p.accountId ?? "")}/ai/v1`;
    return (p.baseUrl || PRESETS[p.type]?.baseUrl || "").replace(/\/+$/, "");
  }

  private headers(p: ProviderConfig): Record<string, string> {
    if (p.type === "sarvam") return { "api-subscription-key": p.apiKey };
    if (p.type === "gemini" && p.kind === "tts") return { "x-goog-api-key": p.apiKey };
    return { authorization: `Bearer ${p.apiKey}` };
  }

  private json(url: string, p: ProviderConfig, body: unknown): Promise<unknown> {
    return this.request(url, p, JSON.stringify(body), { "content-type": "application/json" });
  }

  private async request(url: string, p: ProviderConfig, body: string | FormData, extra: Record<string, string> = {}): Promise<unknown> {
    const response = await this.fetch(url, p, body, extra);
    return response.json();
  }

  private async binary(url: string, p: ProviderConfig, body: unknown): Promise<Buffer> {
    const response = await this.fetch(url, p, JSON.stringify(body), { "content-type": "application/json" });
    return Buffer.from(await response.arrayBuffer());
  }

  private async fetch(url: string, p: ProviderConfig, body: string | FormData, extra: Record<string, string>): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { ...this.headers(p), ...extra },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new ProviderError(`${p.label}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const retry = Number(response.headers.get("retry-after"));
      throw new ProviderError(
        `${p.label}: HTTP ${response.status} ${text.slice(0, 200)}`,
        response.status,
        Number.isFinite(retry) && retry > 0 ? Math.min(retry * 1000, 60 * 60_000) : undefined,
      );
    }
    return response;
  }

  private stat(id: string) {
    let s = this.stats.get(id);
    if (!s) this.stats.set(id, (s = { ok: 0, failed: 0 }));
    return s;
  }
}
