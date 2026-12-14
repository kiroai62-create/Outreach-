/**
 * CSV import for outreach campaigns. Any CSV works: the columns that look like a business name,
 * phone, address, website, city, category or email are picked up by their header; every other
 * column is kept as "extra" and handed to the AI as extra detail about that business.
 */

/** Splits CSV text into rows. Handles quotes, "" escapes, newlines inside quotes, BOM, ; and tab. */
export function parseCsv(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, "");
  const delimiter = detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"' && field === "") quoted = true;
    else if (c === delimiter) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  return rows;
}

/** Picks the delimiter that appears most in the first line (outside quotes). */
export function detectDelimiter(text: string): "," | ";" | "\t" {
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  let quoted = false;
  for (const c of text.slice(0, 4000)) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && c in counts) counts[c]!++;
    else if (!quoted && (c === "\n" || c === "\r")) break;
  }
  const best = (Object.entries(counts).sort((a, b) => b[1] - a[1])[0] ?? [","])[0];
  return counts[best!]! > 0 ? (best as "," | ";" | "\t") : ",";
}

export type LeadField = "name" | "phone" | "address" | "website" | "city" | "category" | "email";
export type ColumnMap = Partial<Record<LeadField, number>>;

const ALIASES: Record<LeadField, string[]> = {
  name: ["name", "title", "businessname", "business", "company", "companyname", "shopname", "placename", "organization", "organisation", "firm"],
  phone: ["phone", "phonenumber", "mobile", "mobilenumber", "contact", "contactnumber", "contactno", "telephone", "tel", "whatsapp", "phoneunformatted", "phone1", "mobileno", "phoneno", "number"],
  address: ["address", "fulladdress", "streetaddress", "street", "location", "formattedaddress"],
  website: ["website", "web", "url", "site", "websiteurl", "domain", "weburl", "link"],
  city: ["city", "town", "district", "locality"],
  category: ["category", "categoryname", "type", "businesstype", "industry", "niche", "segment"],
  email: ["email", "emailaddress", "mail", "emailid"],
};

const key = (header: string) => header.toLowerCase().replace(/[^a-z0-9]/g, "");

/** First column whose header matches an alias, in the order the aliases are listed. */
export function mapColumns(headers: string[]): ColumnMap {
  const keys = headers.map(key);
  const map: ColumnMap = {};
  const used = new Set<number>();
  for (const field of Object.keys(ALIASES) as LeadField[]) {
    for (const alias of ALIASES[field]) {
      const index = keys.findIndex((k, i) => k === alias && !used.has(i));
      if (index >= 0) {
        map[field] = index;
        used.add(index);
        break;
      }
    }
  }
  return map;
}

export interface Phone {
  /** What the phone dials: "+919876543210" for mobiles, "06122234567" for Indian landlines. */
  dial: string;
  /** Digits with country code for WhatsApp, only for mobile numbers. */
  whatsapp?: string;
  /** Last ten digits, used to find the same business twice and for the do-not-call list. */
  key: string;
  mobile: boolean;
}

/**
 * Turns the many ways a phone number is written into one dialable number. A cell may hold several
 * numbers ("98765 43210, 0612 223344"); the first mobile wins, else the first number.
 */
export function normalizePhone(raw: string | undefined, countryCode = "91"): Phone | undefined {
  if (!raw) return undefined;
  const candidates = raw
    .split(/[,;/|\n]+|\s{2,}|\s+or\s+/i)
    .map((part) => parseOne(part, countryCode))
    .filter((p): p is Phone => Boolean(p));
  return candidates.find((p) => p.mobile) ?? candidates[0];
}

function parseOne(part: string, countryCode: string): Phone | undefined {
  const trimmed = part.trim();
  if (!trimmed) return undefined;
  const plus = trimmed.startsWith("+");
  let digits = trimmed.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  else if (!plus) {
    // Local style: 0 or the country code in front.
    if (countryCode === "91" && digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
    // 0 + mobile (07/08/09...). "06xx" is kept: Patna 0612, Ranchi 0651 and similar are landlines.
    else if (countryCode === "91" && digits.length === 11 && digits.startsWith("0") && /^[7-9]/.test(digits.slice(1))) digits = digits.slice(1);
  }
  if (plus || trimmed.replace(/\D/g, "").startsWith("00")) {
    if (digits.length < 8 || digits.length > 15) return undefined;
    const indian = digits.startsWith("91") && digits.length === 12;
    const national = indian ? digits.slice(2) : undefined;
    return {
      dial: `+${digits}`,
      whatsapp: !indian || /^[6-9]/.test(national!) ? digits : undefined,
      key: digits.slice(-10),
      mobile: !indian || /^[6-9]\d{9}$/.test(national!),
    };
  }
  if (countryCode === "91") {
    if (/^[6-9]\d{9}$/.test(digits)) return { dial: `+91${digits}`, whatsapp: `91${digits}`, key: digits, mobile: true };
    // STD landline written with its leading 0, e.g. 0612 2234567.
    if (/^0\d{9,10}$/.test(digits)) return { dial: digits, key: digits.slice(-10), mobile: false };
    return undefined;
  }
  if (digits.length >= 8 && digits.length <= 15) {
    const full = digits.startsWith(countryCode) ? digits : `${countryCode}${digits.replace(/^0+/, "")}`;
    return { dial: `+${full}`, whatsapp: full, key: full.slice(-10), mobile: true };
  }
  return undefined;
}

/** "devsarun.com/x", "www.shop.in" and "https://shop.in/" all become a full https URL. */
export function normalizeWebsite(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value || /^(n\/?a|none|no|-|null)$/i.test(value)) return undefined;
  const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value.replace(/^\/+/, "")}`;
  try {
    const url = new URL(withScheme);
    return url.hostname.includes(".") ? url.toString().replace(/\/$/, "") : undefined;
  } catch {
    return undefined;
  }
}

export interface ParsedLead {
  /** Row number in the file (the header is row 1). */
  row: number;
  name: string;
  phone: Phone;
  address: string;
  website?: string;
  city: string;
  category: string;
  email: string;
  extra: Record<string, string>;
}

export interface SkippedRow {
  row: number;
  reason: string;
}

export interface ParsedCsv {
  headers: string[];
  mapping: ColumnMap;
  leads: ParsedLead[];
  skipped: SkippedRow[];
}

export interface ParseOptions {
  countryCode?: string;
  /** City to use when the file has no city column or the cell is empty. */
  defaultCity?: string;
  /** Normalised number keys that must never be called (do-not-call list). */
  blocked?: ReadonlySet<string>;
}

/** Reads a whole file. Rows without a usable phone, and repeated numbers, are skipped with a reason. */
export function parseLeads(text: string, options: ParseOptions = {}): ParsedCsv {
  const rows = parseCsv(text);
  if (!rows.length) return { headers: [], mapping: {}, leads: [], skipped: [] };
  const headers = rows[0]!.map((h) => h.trim());
  const mapping = mapColumns(headers);
  if (mapping.phone === undefined) {
    throw new Error(`No phone column found. Headers seen: ${headers.filter(Boolean).join(", ") || "(none)"}. Name the column "phone" or "mobile".`);
  }
  const mapped = new Set(Object.values(mapping));
  const leads: ParsedLead[] = [];
  const skipped: SkippedRow[] = [];
  const seen = new Set<string>();
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r]!;
    const cell = (field: LeadField) => (mapping[field] === undefined ? "" : (cells[mapping[field]!] ?? "").trim());
    const phone = normalizePhone(cell("phone"), options.countryCode);
    const row = r + 1;
    if (!phone) {
      skipped.push({ row, reason: cell("phone") ? "invalid phone number" : "no phone number" });
      continue;
    }
    if (options.blocked?.has(phone.key)) {
      skipped.push({ row, reason: "on the do-not-call list" });
      continue;
    }
    if (seen.has(phone.key)) {
      skipped.push({ row, reason: "same number appears earlier in the file" });
      continue;
    }
    seen.add(phone.key);
    const extra: Record<string, string> = {};
    headers.forEach((header, i) => {
      const value = (cells[i] ?? "").trim();
      if (header && value && !mapped.has(i)) extra[header] = value.slice(0, 300);
    });
    leads.push({
      row,
      name: cell("name") || "",
      phone,
      address: cell("address"),
      website: normalizeWebsite(cell("website")),
      city: cell("city") || options.defaultCity?.trim() || "",
      category: cell("category"),
      email: cell("email"),
      extra,
    });
  }
  return { headers, mapping, leads, skipped };
}

/** Escapes one CSV cell, and neutralises spreadsheet formulas (=, +, -, @ at the start). */
export function csvCell(value: unknown): string {
  let s = value === undefined || value === null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
