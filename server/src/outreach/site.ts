import type { SettingsStore } from "../db.js";

/**
 * What the AI knows about your own website. The server reads the site (home page and a few pages
 * it links to) and keeps the plain text, so the agent can explain your services from your words.
 * Sites that block bots or draw everything with JavaScript give little text; the console then
 * shows a warning and you can paste the services by hand.
 */
export interface SiteSnapshot {
  url: string;
  text: string;
  fetchedAt?: string;
  ok: boolean;
  pages: number;
  error?: string;
}

export const DEFAULT_SITE_URL = "https://devsarun.io";
const MAX_PAGES = 6;
const MAX_CHARS = 9000;
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const USEFUL_PATH = /service|about|contact|pricing|price|plan|work|portfolio|project|solution|product|ai|call|whatsapp|web/i;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', ndash: "-", mdash: "-", hellip: "..." };

export function htmlToText(html: string): string {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "";
  const description = /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i.exec(html)?.[1] ?? /<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i.exec(html)?.[1] ?? "";
  const body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|head)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?(p|div|section|article|header|footer|nav|main|ul|ol|li|h[1-6]|br|tr|td|th|table|form|button|a)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const decoded = `${title}\n${description}\n${body}`
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)))
    .replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const raw of decoded.split("\n")) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (line.length < 2 || seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines.join("\n");
}

/** Links to other pages of the same site, most promising first. */
export function sameSiteLinks(html: string, base: URL): string[] {
  const found = new Map<string, number>();
  for (const match of html.matchAll(/<a\b[^>]*\bhref=["']([^"'#]+)["']/gi)) {
    try {
      const url = new URL(match[1]!, base);
      if (url.hostname !== base.hostname || !/^https?:$/.test(url.protocol)) continue;
      if (/\.(png|jpe?g|gif|svg|webp|pdf|zip|css|js|ico|xml|mp4)$/i.test(url.pathname)) continue;
      url.hash = "";
      url.search = "";
      const href = url.toString().replace(/\/$/, "");
      if (href === base.toString().replace(/\/$/, "")) continue;
      found.set(href, USEFUL_PATH.test(url.pathname) ? 1 : 0);
    } catch {
      /* not a usable link */
    }
  }
  return [...found.entries()].sort((a, b) => b[1] - a[1]).map(([href]) => href);
}

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

async function page(url: string, fetcher: Fetcher): Promise<string> {
  const response = await fetcher(url, {
    headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml", "accept-language": "en-IN,en;q=0.9,hi;q=0.8" },
    redirect: "follow",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.text()).slice(0, 600_000);
}

export async function readSite(url: string, fetcher: Fetcher = fetch): Promise<SiteSnapshot> {
  const result: SiteSnapshot = { url, text: "", ok: false, pages: 0, fetchedAt: new Date().toISOString() };
  let base: URL;
  try {
    base = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
    result.url = base.toString().replace(/\/$/, "");
  } catch {
    return { ...result, error: "not a valid web address" };
  }
  try {
    const home = await page(base.toString(), fetcher);
    const texts = [htmlToText(home)];
    result.pages = 1;
    for (const link of sameSiteLinks(home, base).slice(0, MAX_PAGES - 1)) {
      try {
        texts.push(`--- ${new URL(link).pathname || "/"} ---\n${htmlToText(await page(link, fetcher))}`);
        result.pages++;
      } catch {
        /* a broken page does not stop the rest */
      }
    }
    result.text = texts.join("\n\n").slice(0, MAX_CHARS);
    result.ok = result.text.replace(/\s/g, "").length >= 120;
    if (!result.ok) result.error = "the site gave almost no readable text (it may need JavaScript, or block bots)";
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  }
  return result;
}

/** "https://www.devsarun.tech/" is said as "devsarun dot tech". */
export function spokenAddress(url: string): string {
  try {
    return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, "").replace(/\./g, " dot ");
  } catch {
    return url;
  }
}

interface SavedSite {
  url: string;
  /** Services and facts typed in by hand; always used, whatever the site gave. */
  manual: string;
  snapshot?: SiteSnapshot;
}

export class SiteKnowledge {
  constructor(
    private readonly settings: Pick<SettingsStore, "get" | "set">,
    private readonly defaultUrl = DEFAULT_SITE_URL,
    private readonly fetcher: Fetcher = fetch,
  ) {}

  private saved(): SavedSite {
    return { url: this.defaultUrl, manual: "", ...this.settings.get<Partial<SavedSite>>("outreach:site") };
  }

  view(): SavedSite {
    return this.saved();
  }

  update(patch: { url?: string; manual?: string }): SavedSite {
    const current = this.saved();
    const next: SavedSite = {
      ...current,
      url: patch.url?.trim() || current.url,
      manual: patch.manual === undefined ? current.manual : patch.manual.slice(0, 6000),
    };
    // A new address makes the old text wrong.
    if (next.url !== current.url) delete next.snapshot;
    this.settings.set("outreach:site", next);
    return next;
  }

  async refresh(): Promise<SavedSite> {
    const current = this.saved();
    const snapshot = await readSite(current.url, this.fetcher);
    // A failed read must not erase text that worked before.
    const next: SavedSite = { ...current, snapshot: snapshot.ok || !current.snapshot?.ok ? snapshot : { ...current.snapshot, error: `last refresh failed: ${snapshot.error}` } };
    this.settings.set("outreach:site", next);
    return next;
  }

  /** The text given to the AI: your own notes first, then what the site says. */
  forPrompt(): string {
    const s = this.saved();
    const parts: string[] = [`Website address: ${s.url}. Say it aloud as "${spokenAddress(s.url)}".`];
    if (s.manual.trim()) parts.push(`Notes from the owner about the services:\n${s.manual.trim()}`);
    if (s.snapshot?.text.trim()) parts.push(`Text read from ${s.url} (reference only):\n${s.snapshot.text.trim()}`);
    return parts.join("\n\n");
  }

  start(everyMs = 24 * 60 * 60_000): void {
    setTimeout(() => void this.refresh().catch(() => {}), 5_000).unref();
    setInterval(() => void this.refresh().catch(() => {}), everyMs).unref();
  }
}
