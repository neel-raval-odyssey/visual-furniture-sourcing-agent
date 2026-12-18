import type { Conversation, Message, ResultFilter } from "./store";

/**
 * Conversations are durable records: every upload, every refinement and every
 * finished job leaves a message, so a person can come back weeks later and
 * see their catalogues, furniture and results. Progress itself is read from
 * the persisted ingestion jobs, not written as chat messages.
 *
 * Refinement is optional and deterministic: a typed request such as "chairs
 * under 50 dollars", "MOQ below 100", "only verified" or "cheapest first"
 * becomes a filter on the results. No language model is involved, so nothing
 * is sent anywhere and it costs nothing; unrecognised text is answered
 * honestly with what can be filtered.
 */

export function appendMessages(c: Conversation, messages: Message[]): void {
  c.messages.push(...messages);
  c.updatedAt = messages.at(-1)?.at ?? c.updatedAt;
}

export const EMPTY_FILTER: ResultFilter = { maxPrice: null, currency: null, maxMoq: null, category: null, verifiedOnly: false, sort: "relevance" };

const CURRENCY_WORDS: [RegExp, string][] = [
  [/\$|usd|dollars?/i, "USD"],
  [/€|eur|euros?/i, "EUR"],
  [/£|gbp|pounds?/i, "GBP"],
  [/₹|inr|rupees?/i, "INR"],
  [/¥|cny|rmb|yuan/i, "CNY"],
];
const CATEGORY_WORDS = ["chair", "table", "sofa", "bed", "stool", "bench", "cabinet", "desk", "shelf", "wardrobe", "dresser", "lamp", "armchair", "sideboard", "ottoman"];

export interface ParsedRefinement {
  filter: ResultFilter;
  understood: string[];
  understoodNothing: boolean;
}

export function parseRefinement(text: string, current: ResultFilter | null): ParsedRefinement {
  const t = text.toLowerCase();
  if (/\b(reset|clear|show (me )?everything|remove (the )?filters?|all results)\b/.test(t)) return { filter: { ...EMPTY_FILTER }, understood: ["all filters removed"], understoodNothing: false };
  const f: ResultFilter = { ...(current ?? EMPTY_FILTER) };
  const understood: string[] = [];
  const number = (s: string) => Number(s.replace(/,/g, ""));
  const moq = /\b(?:moq|min(?:imum)?\.?\s*order(?:\s*quantity)?)\s*(?:of\s*|is\s*|at\s*most\s*|under\s*|below\s*|less\s*than\s*|<=?\s*|max(?:imum)?\s*|up\s*to\s*)?(\d[\d,]*)/.exec(t) ?? /\b(?:under|below|less\s*than|at\s*most|max(?:imum)?|up\s*to)\s*(\d[\d,]*)\s*(?:pieces|pcs|units|sets)?\s*(?:moq|min(?:imum)?\.?\s*order)/.exec(t);
  if (moq) {
    f.maxMoq = number(moq[1]);
    understood.push(`minimum order at most ${f.maxMoq}`);
  }
  const textWithoutMoq = moq ? t.replace(moq[0], " ") : t;
  const price = /\b(?:under|below|less\s*than|cheaper\s*than|at\s*most|max(?:imum)?|up\s*to|budget(?:\s*of)?|<=?)\s*([$€£₹¥])?\s*(\d[\d,]*(?:\.\d+)?)\s*([a-z$€£₹¥]+)?/.exec(textWithoutMoq);
  if (price) {
    f.maxPrice = number(price[2]);
    const cur = CURRENCY_WORDS.find(([re]) => re.test(`${price[1] ?? ""} ${price[3] ?? ""}`))?.[1] ?? null;
    f.currency = cur;
    understood.push(`price at most ${cur ? `${cur} ` : ""}${f.maxPrice}${cur ? "" : " (in the listing's own currency)"}`);
  }
  if (/\b(verified|checked|detailed check|design check)\b/.test(t) && /\b(only|just)\b/.test(t)) {
    f.verifiedOnly = true;
    understood.push("only products with a detailed design check");
  }
  const cat = CATEGORY_WORDS.find((w) => new RegExp(`\\b${w}s?\\b`).test(t));
  if (cat) {
    f.category = cat;
    understood.push(`only ${cat}s`);
  }
  if (/\b(cheapest|lowest price|sort by price|by price)\b/.test(t)) {
    f.sort = "price";
    understood.push("cheapest first");
  } else if (/\b(lowest moq|smallest (minimum )?order|sort by moq)\b/.test(t)) {
    f.sort = "moq";
    understood.push("smallest minimum order first");
  } else if (/\b(best match|most similar|relevance)\b/.test(t)) {
    f.sort = "relevance";
    understood.push("closest designs first");
  }
  return { filter: f, understood, understoodNothing: understood.length === 0 };
}

export function refinementReply(p: ParsedRefinement): string {
  if (p.understoodNothing) return "I can narrow the results by price, minimum order, furniture type or detailed design checks, and sort them by price or minimum order. For example: \"chairs under 80 dollars\", \"MOQ below 100\", \"only verified\", \"cheapest first\", or \"clear filters\".";
  return `Showing ${p.understood.join(", ")}.`;
}
