import { canonicalListingUrl, type EvidenceDocument, type ExtractedFields, type Field, type FieldProvenance, type Found, type NormalizedProduct, type PriceTier, type ProductEvidenceExtractor } from "./evidence";
import { EXTRACTORS } from "./extractors";

/**
 * From evidence documents to one normalised product per listing, with
 * deterministic quality checks. Nothing here asks a person: a value that
 * fails a check, or on which sources disagree, is withheld (null) and the
 * reason kept for the developer workspace.
 */

type Key = keyof Omit<ExtractedFields, "marketplaceProductId">;
const FIELDS: Key[] = ["title", "supplierName", "supplierProfileUrl", "supplierLocation", "category", "images", "priceTiers", "samplePrice", "minimumOrder", "attributes"];

/** Fields where two sources may legitimately differ in detail (merged, not compared). */
const MERGED: ReadonlySet<Key> = new Set(["images", "attributes"]);

const same = (a: unknown, b: unknown): boolean => {
  if (typeof a === "string" && typeof b === "string") return a.trim().toLowerCase().replace(/[.,\s]+/g, " ") === b.trim().toLowerCase().replace(/[.,\s]+/g, " ");
  return JSON.stringify(a) === JSON.stringify(b);
};

function provenance(doc: EvidenceDocument, f: Found<unknown>, status: FieldProvenance["status"], note?: string): FieldProvenance {
  return { documentId: doc.documentId, locator: f.locator, method: f.method, retrievedAt: doc.retrievedAt, status, ...(note ?? f.note ? { note: note ?? f.note } : {}) };
}

const unavailable = <T>(): Field<T> => ({ value: null, provenance: [], status: "unavailable" });

interface Observation<T> {
  value: T;
  doc: EvidenceDocument;
  found: Found<T>;
}

function decide<T>(key: Key, seen: Observation<T>[]): Field<T> {
  if (seen.length === 0) return unavailable();
  if (MERGED.has(key)) {
    if (key === "images") {
      const all = new Map<string, unknown>();
      for (const s of seen) for (const im of s.value as { url: string }[]) if (!all.has(im.url)) all.set(im.url, im);
      return { value: [...all.values()] as T, provenance: seen.map((s) => provenance(s.doc, s.found, "valid")), status: "valid" };
    }
    // Attributes: a name with two different values is withheld, not overwritten.
    const merged: Record<string, string> = {};
    const disputed = new Set<string>();
    for (const s of seen) {
      for (const [k, v] of Object.entries(s.value as Record<string, string>)) {
        if (k in merged && merged[k] !== v) disputed.add(k);
        else merged[k] = v;
      }
    }
    for (const k of disputed) delete merged[k];
    const note = disputed.size ? `values that disagree withheld: ${[...disputed].join(", ")}` : undefined;
    return { value: merged as T, provenance: seen.map((s) => provenance(s.doc, s.found, "valid", note)), status: "valid" };
  }
  const first = seen[0];
  const disagree = seen.filter((s) => !same(s.value, first.value));
  if (disagree.length === 0) return { value: first.value, provenance: seen.map((s) => provenance(s.doc, s.found, "valid")), status: "valid" };
  // Sources disagree: nothing is chosen silently.
  return {
    value: null,
    status: "conflict",
    provenance: seen.map((s) => provenance(s.doc, s.found, "conflict", "sources disagree")),
    alternatives: seen.map((s) => ({ value: s.value, provenance: provenance(s.doc, s.found, "conflict") })),
  };
}

const reject = <T>(f: Field<T>, note: string): Field<T> => ({ value: null, status: "rejected", provenance: f.provenance.map((p) => ({ ...p, status: "rejected" as const, note })), alternatives: f.value !== null ? [{ value: f.value, provenance: { ...f.provenance[0], status: "rejected", note } }] : f.alternatives });

export interface ExtractionResult {
  products: NormalizedProduct[];
  /** Documents that could not be attributed to a listing, and why. */
  rejectedDocuments: { documentId: string; reason: string }[];
  /** Extractor id → documents it produced fields for. */
  extractorUse: Record<string, number>;
}

/** Runs every applicable extractor over every document, groups by listing, checks and merges. */
export function extractProducts(docs: readonly EvidenceDocument[], extractors: readonly ProductEvidenceExtractor[] = EXTRACTORS): ExtractionResult {
  const rejectedDocuments: ExtractionResult["rejectedDocuments"] = [];
  const extractorUse: Record<string, number> = {};
  type Entry = { listingUrl: string; obs: Map<Key, Observation<unknown>[]>; docs: EvidenceDocument[]; checks: NormalizedProduct["checks"] };
  const byId = new Map<string, Entry>();

  for (const doc of docs) {
    const listing = canonicalListingUrl(doc.listingUrl);
    if (!listing) {
      rejectedDocuments.push({ documentId: doc.documentId, reason: "not an Alibaba.com product-detail address" });
      continue;
    }
    const checks: NormalizedProduct["checks"] = [];
    const perDoc: { ex: ProductEvidenceExtractor; out: Partial<ExtractedFields> }[] = [];
    for (const ex of extractors) {
      if (!ex.accepts(doc)) continue;
      const out = ex.extract(doc);
      if (Object.keys(out).length) {
        perDoc.push({ ex, out });
        extractorUse[ex.id] = (extractorUse[ex.id] ?? 0) + 1;
      }
    }
    // Identity: every id the document states must be the listing's own.
    const stated = perDoc.map((p) => p.out.marketplaceProductId).filter((f): f is Found<string> => Boolean(f));
    const foreign = stated.filter((f) => f.value !== listing.id);
    if (foreign.length) {
      rejectedDocuments.push({ documentId: doc.documentId, reason: `states product ${foreign[0].value} (${foreign[0].locator}), not ${listing.id}` });
      continue;
    }
    checks.push({ check: "listing identity", outcome: stated.length ? "passed" : "flagged", detail: stated.length ? `product ${listing.id} confirmed by ${stated.map((s) => s.locator).join(", ")}` : `product ${listing.id} from the listing address only` });

    const entry: Entry = byId.get(listing.id) ?? { listingUrl: listing.url, obs: new Map(), docs: [], checks: [] };
    entry.docs.push(doc);
    entry.checks.push(...checks);
    // Within one document, the higher-priority extractor wins a field; lower ones only fill gaps.
    for (const key of FIELDS) {
      const firstHit = perDoc.find((p) => p.out[key]);
      if (!firstHit) continue;
      const f = firstHit.out[key] as Found<unknown>;
      const list = entry.obs.get(key) ?? [];
      list.push({ value: f.value, doc, found: f });
      entry.obs.set(key, list);
      if (!MERGED.has(key)) {
        // A lower-priority extractor in the same document that disagrees is recorded as a check, not a conflict.
        for (const other of perDoc) {
          const o = other.out[key] as Found<unknown> | undefined;
          if (o && other !== firstHit && !same(o.value, f.value)) entry.checks.push({ check: `${key} cross-check`, outcome: "flagged", detail: `${firstHit.ex.id} (${f.locator}) and ${other.ex.id} (${o.locator}) differ; ${firstHit.ex.id} used` });
        }
      }
    }
    byId.set(listing.id, entry);
  }

  const products: NormalizedProduct[] = [];
  for (const [id, e] of byId) {
    const field = <T>(k: Key) => decide<T>(k, (e.obs.get(k) ?? []) as Observation<T>[]);
    const p: NormalizedProduct = {
      marketplaceProductId: id,
      listingUrl: e.listingUrl,
      title: field("title"),
      supplierName: field("supplierName"),
      supplierProfileUrl: field("supplierProfileUrl"),
      supplierLocation: field("supplierLocation"),
      category: field("category"),
      images: field("images"),
      priceTiers: field("priceTiers"),
      samplePrice: field("samplePrice"),
      minimumOrder: field("minimumOrder"),
      attributes: field("attributes"),
      sources: e.docs.map((d) => ({ documentId: d.documentId, acquisition: d.acquisition, retrievedAt: d.retrievedAt })),
      checks: e.checks,
    };
    if (e.docs.length > 1) p.checks.push({ check: "duplicates", outcome: "passed", detail: `${e.docs.length} documents describe this listing; merged with each value's provenance kept` });
    products.push(applyQualityChecks(p));
  }
  return { products, rejectedDocuments, extractorUse };
}

/** Problems with a set of price tiers, or null when coherent. */
export function tierProblem(tiers: PriceTier[]): string | null {
  if (tiers.length === 0) return "no tiers";
  const sorted = [...tiers].sort((a, b) => a.minQuantity - b.minQuantity);
  const currencies = new Set(sorted.map((t) => t.currency));
  if (currencies.size > 1) return `mixed currencies (${[...currencies].join(", ")})`;
  if (sorted.some((t) => t.price <= 0)) return "a tier has no positive price";
  for (const [i, t] of sorted.entries()) {
    if (t.maxQuantity !== null && t.maxQuantity < t.minQuantity) return `tier ${t.minQuantity}–${t.maxQuantity} is inverted`;
    const next = sorted[i + 1];
    if (!next) continue;
    if (t.maxQuantity === null) return `an open-ended tier (${t.minQuantity}+) is followed by another`;
    if (next.minQuantity <= t.maxQuantity) return `tiers ${t.minQuantity}–${t.maxQuantity} and ${next.minQuantity}–${next.maxQuantity ?? "…"} overlap`;
  }
  const units = new Set(sorted.map((t) => t.unit).filter(Boolean));
  if (units.size > 1) return `mixed units (${[...units].join(", ")})`;
  return null;
}

export function applyQualityChecks(p: NormalizedProduct): NormalizedProduct {
  const out = { ...p, checks: [...p.checks] };
  const note = (check: string, outcome: "passed" | "flagged" | "failed", detail: string) => out.checks.push({ check, outcome, detail });

  // Price tiers: coherent boundaries, one currency; sorted.
  if (out.priceTiers.value) {
    const problem = tierProblem(out.priceTiers.value);
    if (problem) {
      out.priceTiers = reject(out.priceTiers, problem);
      note("price tiers", "failed", `withheld: ${problem}`);
    } else {
      const sorted = [...out.priceTiers.value].sort((a, b) => a.minQuantity - b.minQuantity);
      out.priceTiers = { ...out.priceTiers, value: sorted };
      const gaps = sorted.slice(1).filter((t, i) => sorted[i].maxQuantity !== null && t.minQuantity !== sorted[i].maxQuantity! + 1);
      note("price tiers", gaps.length ? "flagged" : "passed", `${sorted.length} tier(s), ${sorted[0].currency ?? "currency not stated"}${gaps.length ? `; quantity gap before ${gaps.map((g) => g.minQuantity).join(", ")}` : ""}`);
      if (sorted.some((t) => t.currency === null)) note("price currency", "flagged", "the page does not state the currency unambiguously; prices kept without one");
    }
  }

  // Minimum order: stated, or the first tier's lowest quantity; both must agree.
  const first = out.priceTiers.value?.[0] ?? null;
  if (out.minimumOrder.value && first) {
    const m = out.minimumOrder.value;
    if (m.quantity !== first.minQuantity) {
      out.minimumOrder = { ...out.minimumOrder, value: null, status: "conflict", alternatives: [{ value: m, provenance: out.minimumOrder.provenance[0] }, { value: { quantity: first.minQuantity, unit: first.unit }, provenance: { ...out.priceTiers.provenance[0], note: "lowest quantity of the first price tier" } }] };
      note("minimum order", "flagged", `stated ${m.quantity} but the first price tier starts at ${first.minQuantity}; withheld`);
    } else if (m.unit && first.unit && m.unit !== first.unit) {
      note("minimum order", "flagged", `unit ${m.unit} differs from the price tiers' ${first.unit}`);
    } else note("minimum order", "passed", `${m.quantity} ${m.unit ?? first.unit ?? ""} matches the first price tier`.trim());
  } else if (!out.minimumOrder.value && first && out.minimumOrder.status === "unavailable") {
    out.minimumOrder = {
      value: { quantity: first.minQuantity, unit: first.unit },
      status: "valid",
      provenance: out.priceTiers.provenance.map((pv) => ({ ...pv, method: "derived" as const, note: "not stated; the lowest quantity of the first price tier (Alibaba.com price tiers start at the minimum order)" })),
    };
    note("minimum order", "flagged", `not stated; ${first.minQuantity} derived from the first price tier`);
  }

  // Sample price is never a unit price.
  if (out.samplePrice.value && out.priceTiers.value?.some((t) => t.price === out.samplePrice.value!.price)) note("sample price", "flagged", "a sample price equals a tier price; check the page layout profile");

  // Supplier: a storefront without a name (or a name without a storefront) is kept but flagged.
  if (out.supplierName.value && out.supplierProfileUrl.value) note("supplier", "passed", "name and storefront both from this listing's evidence");
  else if (out.supplierName.value || out.supplierProfileUrl.value) note("supplier", "flagged", out.supplierName.value ? "storefront address not found" : "storefront found without a company name");

  // Images: remote pictures must be on Alibaba.com's own hosts.
  if (out.images.value) {
    const foreign = out.images.value.filter((im) => !im.url.startsWith("local:") && !/^https:\/\/([a-z0-9-]+\.)*(alicdn\.com|alibaba\.com)\//.test(im.url));
    if (foreign.length) {
      const kept = out.images.value.filter((im) => !foreign.includes(im));
      out.images = kept.length ? { ...out.images, value: kept } : reject(out.images, "pictures are not on Alibaba.com's image hosts");
      note("images", kept.length ? "flagged" : "failed", `${foreign.length} picture(s) not on Alibaba.com's image hosts dropped`);
    } else note("images", "passed", `${out.images.value.length} picture(s) from this listing`);
  }
  return out;
}

/** Share of the main fields known, for measuring extraction coverage. */
export function completeness(p: NormalizedProduct): { known: number; of: number; missing: string[] } {
  const main: [string, Field<unknown>][] = [
    ["title", p.title],
    ["supplier name", p.supplierName],
    ["supplier storefront", p.supplierProfileUrl],
    ["picture", p.images],
    ["price tiers", p.priceTiers],
    ["minimum order", p.minimumOrder],
  ];
  const missing = main.filter(([, f]) => f.value === null).map(([n]) => n);
  return { known: main.length - missing.length, of: main.length, missing };
}
