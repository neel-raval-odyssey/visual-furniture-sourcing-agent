/**
 * Deterministic parsing of the short texts product pages use for prices,
 * quantities and minimum orders. Every parser returns null rather than guess:
 * an ambiguous currency symbol ("$", "¥") gives a null currency unless the
 * caller supplies one the document states explicitly.
 */

export interface Money {
  amount: number;
  /** ISO 4217, or null when the text does not say unambiguously. */
  currency: string | null;
  /** The symbol or code as written, for provenance. */
  marker: string | null;
}

/** Symbols and prefixed symbols that name one currency; checked before the bare, ambiguous ones. */
const SYMBOLS: [RegExp, string | null][] = [
  [/US\$/, "USD"],
  [/CA\$|(?<![A-Za-z])C\$/, "CAD"],
  [/AU\$|(?<![A-Za-z])A\$/, "AUD"],
  [/HK\$/, "HKD"],
  [/(?<![A-Za-z])S\$/, "SGD"],
  [/(?<![A-Za-z])R\$/, "BRL"],
  [/CN¥|RMB/, "CNY"],
  [/JP¥/, "JPY"],
  [/₹|\bRs\.?(?=\s|\d|$)/, "INR"],
  [/€/, "EUR"],
  [/£/, "GBP"],
  [/₩/, "KRW"],
  [/₽/, "RUB"],
  [/₺/, "TRY"],
];
/** Ambiguous on their own: the currency stays unknown unless the document states it. */
const AMBIGUOUS = [/\$/, /¥|￥/];

/**
 * Currency codes Alibaba.com can display prices in. A closed list on purpose: any three capital letters
 * ("MOQ", "FOB", "TOP", "ALL") are not a currency, even where ISO 4217 happens to define them.
 */
const ISO_CODES: ReadonlySet<string> = new Set(
  "USD EUR GBP CNY INR JPY CAD AUD HKD SGD KRW BRL RUB TRY MXN CHF SEK NOK DKK PLN AED SAR ZAR NZD THB MYR IDR VND PKR BDT EGP NGN ILS CZK HUF RON KES TWD CLP COP UAH KZT".split(" "),
);

/**
 * "1,552.59" → 1552.59; "1.552,59" → 1552.59; "1,55,259" → 155259; "1,000" → 1000 (Alibaba.com's English
 * grouping). Null when not a plain number, and for "1.552" (one dot, three digits after it): a decimal in one
 * convention and a thousand in another, so it is not read at all.
 */
export function parseNumber(raw: string): number | null {
  const s = raw.replace(/[\s  ]/g, "");
  if (!/^\d[\d.,]*$/.test(s)) return null;
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  let normal: string;
  if (lastDot >= 0 && lastComma >= 0) normal = lastComma > lastDot ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  else if (lastComma >= 0) {
    const tail = s.length - lastComma - 1;
    // One comma followed by 1–2 digits is a decimal comma; otherwise commas group thousands.
    normal = (s.match(/,/g)!.length === 1 && tail > 0 && tail <= 2) ? s.replace(",", ".") : s.replace(/,/g, "");
  } else {
    const dots = s.match(/\./g)?.length ?? 0;
    if (dots === 1 && /^[1-9]\d{0,2}\.\d{3}$/.test(s)) return null;
    normal = dots > 1 ? s.replace(/\./g, "") : s;
  }
  const n = Number(normal);
  return Number.isFinite(n) ? n : null;
}

/** A single price such as "₹1,552.59", "US$ 12.50", "1 234,50 €", "INR 1455.56". */
export function parseMoney(text: string, statedCurrency: string | null = null): Money | null {
  const t = text.replace(/ /g, " ").trim();
  const num = /(\d[\d.,\s ]*\d|\d)/.exec(t);
  if (!num) return null;
  const amount = parseNumber(num[1]);
  if (amount === null) return null;
  const rest = t.slice(0, num.index) + " " + t.slice(num.index + num[0].length);
  for (const [re, code] of SYMBOLS) {
    const m = re.exec(rest);
    if (m) return { amount, currency: code, marker: m[0] };
  }
  for (const w of rest.match(/\b[A-Z]{3}\b/g) ?? []) if (ISO_CODES.has(w)) return { amount, currency: w, marker: w };
  for (const re of AMBIGUOUS) {
    const m = re.exec(rest);
    if (m) return { amount, currency: statedCurrency, marker: m[0] };
  }
  return { amount, currency: statedCurrency, marker: null };
}

/** A price range such as "₹1,455.56 - ₹1,552.59" → two amounts. */
export function parseMoneyRange(text: string, statedCurrency: string | null = null): { min: Money; max: Money } | null {
  const parts = text.split(/\s*[-–—~]\s*(?=[^\d]*\d)/);
  if (parts.length !== 2) return null;
  const a = parseMoney(parts[0], statedCurrency);
  const b = parseMoney(parts[1], statedCurrency);
  if (!a || !b) return null;
  // Two different currencies in one range is not a range.
  if (a.currency && b.currency && a.currency !== b.currency) return null;
  const currency = a.currency ?? b.currency;
  return { min: { ...a, currency }, max: { ...b, currency } };
}

const UNITS: [RegExp, string][] = [
  [/^(pieces?|pcs?\.?|pc)$/i, "piece"],
  [/^sets?$/i, "set"],
  [/^units?$/i, "unit"],
  [/^pairs?$/i, "pair"],
  [/^cartons?$/i, "carton"],
  [/^boxes$|^box$/i, "box"],
  [/^packs?$/i, "pack"],
  [/^bags?$/i, "bag"],
  [/^rolls?$/i, "roll"],
  [/^(square meters?|sq\.? ?m|m2|㎡)$/i, "square meter"],
  [/^(meters?|m)$/i, "meter"],
  [/^(kilograms?|kgs?)$/i, "kilogram"],
  [/^(tons?|tonnes?)$/i, "ton"],
  [/^(containers?|20ft|40ft|40hq)$/i, "container"],
  [/^(lots?)$/i, "lot"],
];

export function normalizeUnit(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const t = raw.trim().replace(/[.:]+$/, "");
  for (const [re, unit] of UNITS) if (re.test(t)) return unit;
  return null;
}

export interface QuantityRange {
  min: number;
  /** Null: "and more". */
  max: number | null;
  unit: string | null;
}

/**
 * Quantity text of a price tier: "200 - 999 pieces", "≥1,000 pieces", ">= 1000 sets", "1000+ pieces",
 * "1,000 pieces +", "2-49 sets". Null for anything else.
 */
export function parseQuantityRange(text: string): QuantityRange | null {
  const t = text.replace(/ /g, " ").replace(/\s+/g, " ").trim();
  const unitOf = (s: string) => normalizeUnit((/([A-Za-z][A-Za-z. ]*?|㎡)\s*\+?\s*$/.exec(s.trim())?.[1] ?? "").trim());
  let m = /^(\d[\d,.]*)\s*[-–~]\s*(\d[\d,.]*)\s*(.*)$/.exec(t);
  if (m) {
    const min = parseNumber(m[1]);
    const max = parseNumber(m[2]);
    if (min === null || max === null || !Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min) return null;
    return { min, max, unit: unitOf(m[3]) };
  }
  m = /^(?:≥|>=|=>|over|from|min\.?)\s*(\d[\d,.]*)\s*(.*)$/i.exec(t);
  if (m) {
    const min = parseNumber(m[1]);
    if (min === null || !Number.isInteger(min) || min < 1) return null;
    return { min, max: null, unit: unitOf(m[2]) };
  }
  m = /^(\d[\d,.]*)\s*\+\s*(.*)$/.exec(t) ?? /^(\d[\d,.]*)\s*([A-Za-z][A-Za-z. ]*)\s*\+$/.exec(t);
  if (m) {
    const min = parseNumber(m[1]);
    if (min === null || !Number.isInteger(min) || min < 1) return null;
    return { min, max: null, unit: unitOf(m[2]) };
  }
  m = /^>\s*(\d[\d,.]*)\s*(.*)$/.exec(t);
  if (m) {
    const n = parseNumber(m[1]);
    if (n === null || !Number.isInteger(n)) return null;
    return { min: n + 1, max: null, unit: unitOf(m[2]) };
  }
  return null;
}

/** "Min. order: 200 pieces", "MOQ 2 sets", "Minimum order quantity: 1,000 pcs". */
export function parseMinimumOrder(text: string): { quantity: number; unit: string | null } | null {
  const t = text.replace(/ /g, " ").replace(/\s+/g, " ").trim();
  const m = /\b(?:min(?:imum)?\.?\s*order(?:\s*quantity)?|moq)\s*[:：]?\s*(\d[\d,.]*)\s*([A-Za-z][A-Za-z. ]*|㎡)?/i.exec(t);
  if (!m) return null;
  const q = parseNumber(m[1]);
  if (q === null || !Number.isInteger(q) || q < 1) return null;
  return { quantity: q, unit: normalizeUnit(m[2]?.trim().split(" ")[0] ?? null) };
}

/** Labels that mark a price as something other than the ordinary per-unit offer. */
export const NON_UNIT_PRICE = /\b(sample|shipping|freight|delivery|logistics|tax|duty|deposit|coupon|discount|save|off|was|original|reference|customi[sz]ation)\b/i;
