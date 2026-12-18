import type { SavedFingerprint } from "../understanding/saved/saved-fingerprint";
import { productIdFromListingUrl } from "../discovery/curated/marketplace-urls";

/**
 * The autonomous sourcing architecture, as three independent contracts:
 *
 * - DiscoverySource: finds genuine Alibaba.com listing identities (and,
 *   where its terms allow, product evidence) for an analysed photo.
 * - ProductEvidenceExtractor: turns one evidence document (a structured
 *   provider record, a saved product record, or a product-page snapshot)
 *   into normalised product fields, each with its own provenance. It never
 *   fetches anything and never fills a gap by assumption.
 * - SourcingOrchestrator: runs discovery → extraction → quality checks →
 *   image evidence → SigLIP 2 shortlist → Sol verification (within the
 *   owner's budget) → recommendations, without asking the end user anything.
 *
 * Whether a source may be used live is decided by the existing provider
 * authorization (discovery/authorization.ts), not here: an available page,
 * address or picture is not permission to collect it.
 */

// ---------------------------------------------------------------- evidence

/** How the evidence document was obtained, which decides what may be done with it. */
export type EvidenceAcquisition =
  /** A product record already saved in this project (operator-recorded or from an earlier authorized run). */
  | "saved_record"
  /** A response from an authorized provider (official API or approved partner). */
  | "authorized_provider"
  /** A product-page snapshot obtained under an authorization that covers it. */
  | "authorized_page_snapshot"
  /** Hand-written test fixture. Never product evidence: the orchestrator rejects it, and no measurement on it describes real pages. */
  | "fixture";

export interface EvidenceDocument {
  /** Stable id of the document within its source (file path, provider record id, …). */
  documentId: string;
  kind: "structured_record" | "html_snapshot";
  acquisition: EvidenceAcquisition;
  /** The listing the document is about, as the source stated it. */
  listingUrl: string;
  retrievedAt: string;
  /** structured_record: the record; html_snapshot: the HTML text. */
  content: unknown;
}

/** Where a value came from and how far it can be trusted. */
export interface FieldProvenance {
  documentId: string;
  /** e.g. "json-ld:offers[0].price", "dom:div.price-item@412", "record:candidates[2].price.min". */
  locator: string;
  /** derived: computed from another field of the same evidence (e.g. a minimum order from the first price tier), never read directly. */
  method: "structured_record" | "json_ld" | "dom_profile" | "text_parse" | "derived";
  retrievedAt: string;
  /**
   * valid: passed every check. conflict: sources disagree; the value is withheld (null) and the alternatives kept.
   * rejected: failed a check; withheld. unavailable: not present in the evidence.
   */
  status: "valid" | "conflict" | "rejected" | "unavailable";
  note?: string;
}

export interface Field<T> {
  value: T | null;
  provenance: FieldProvenance[];
  status: FieldProvenance["status"];
  /** Other values seen for this field (conflicts), with where they came from. */
  alternatives?: { value: T; provenance: FieldProvenance }[];
}

export interface PriceTier {
  minQuantity: number;
  /** Null: "and more". */
  maxQuantity: number | null;
  price: number;
  currency: string | null;
  unit: string | null;
}

export interface ProductImage {
  url: string;
  role: "primary" | "gallery" | "variant";
  width: number | null;
  height: number | null;
}

/** One listing's normalised B2B sourcing information. Unknown values are null, never guessed. */
export interface NormalizedProduct {
  marketplaceProductId: string;
  /** https://www.alibaba.com/product-detail/…_<id>.html without tracking parameters. */
  listingUrl: string;
  title: Field<string>;
  supplierName: Field<string>;
  supplierProfileUrl: Field<string>;
  supplierLocation: Field<string>;
  category: Field<string>;
  images: Field<ProductImage[]>;
  /** Quantity-bound unit prices, as displayed; not quotations. */
  priceTiers: Field<PriceTier[]>;
  /** Price per sample, kept apart from unit prices. */
  samplePrice: Field<{ price: number; currency: string | null; unit: string | null }>;
  minimumOrder: Field<{ quantity: number; unit: string | null }>;
  attributes: Field<Record<string, string>>;
  /** The documents this product was assembled from. */
  sources: { documentId: string; acquisition: EvidenceAcquisition; retrievedAt: string }[];
  /** Plain-language results of the quality checks, for the developer workspace. */
  checks: { check: string; outcome: "passed" | "flagged" | "failed"; detail: string }[];
}

export interface ProductEvidenceExtractor {
  readonly id: string;
  /** Whether this extractor understands the document at all. */
  accepts(doc: EvidenceDocument): boolean;
  /** Fields found; anything absent is simply not returned. */
  extract(doc: EvidenceDocument): Partial<ExtractedFields>;
}

/** What one extractor found in one document: each field with its own provenance. */
export interface ExtractedFields {
  marketplaceProductId: Found<string>;
  title: Found<string>;
  supplierName: Found<string>;
  supplierProfileUrl: Found<string>;
  supplierLocation: Found<string>;
  category: Found<string>;
  images: Found<ProductImage[]>;
  priceTiers: Found<PriceTier[]>;
  samplePrice: Found<{ price: number; currency: string | null; unit: string | null }>;
  minimumOrder: Found<{ quantity: number; unit: string | null }>;
  attributes: Found<Record<string, string>>;
}
export interface Found<T> {
  value: T;
  locator: string;
  method: FieldProvenance["method"];
  note?: string;
}

// ---------------------------------------------------------------- discovery

export interface DiscoveryRequest {
  caseId: string;
  fingerprint: SavedFingerprint;
  /** Owner-configured cap on listings. */
  maxListings: number;
}

export interface DiscoveredListing {
  marketplaceProductId: string;
  listingUrl: string;
  /** Evidence about the listing the source is allowed to provide; may be empty (identity only). */
  evidence: EvidenceDocument[];
  /** Why the source returned it (query, position, catalogue match), for provenance. */
  foundBy: string;
}

export type DiscoveryOutcome =
  | { status: "ok"; listings: DiscoveredListing[]; detail: string }
  /** The source cannot be used (no authorization, no configuration): nothing was requested. */
  | { status: "unavailable"; reason: string }
  | { status: "failed"; reason: string };

export interface DiscoverySource {
  readonly id: string;
  /** "live" sources contact a marketplace or provider; "replay" sources read records already on this computer. */
  readonly mode: "live" | "replay";
  readonly label: string;
  discover(request: DiscoveryRequest): Promise<DiscoveryOutcome>;
}

// ---------------------------------------------------------------- canonical addresses

/** https://www.alibaba.com/product-detail/<slug>_<id>.html with query, fragment and tracking removed; null if not a product page. */
export function canonicalListingUrl(value: string): { url: string; id: string } | null {
  let u: URL;
  try {
    u = new URL(value.startsWith("//") ? `https:${value}` : value);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (host !== "alibaba.com" && !host.endsWith(".alibaba.com")) return null;
  const id = productIdFromListingUrl(u.href);
  if (!id) return null;
  return { url: `https://www.alibaba.com${u.pathname.replace(/\/+$/, "")}`, id };
}

/**
 * A supplier's Alibaba.com storefront without tracking: "https://<shop>.en.alibaba.com/" (mobile "m." variants and
 * query strings such as spm, productId or from are removed). Null for anything that is not a storefront address.
 */
export function canonicalSupplierUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  let u: URL;
  try {
    u = new URL(value.startsWith("//") ? `https:${value}` : value);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase();
  const m = /^([a-z0-9][a-z0-9-]*)\.(?:m\.)?en\.alibaba\.com$/.exec(host);
  if (!m || ["www", "m", "login", "passport", "message", "sale"].includes(m[1])) return null;
  const path = u.pathname.replace(/\/+$/, "");
  // The storefront root, or its company profile page; other paths (product pages, contact forms) are not supplier identities.
  const keep = /^\/(company_profile\.html|company_profile|profile\.html)?$/i.test(path || "/") ? path : "";
  return `https://${m[1]}.en.alibaba.com${keep || "/"}`;
}

/** Strips query and fragment from an image address and makes it https; null for non-http(s). */
export function canonicalImageUrl(value: string): string | null {
  try {
    const u = new URL(value.startsWith("//") ? `https:${value}` : value);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return `https://${u.hostname.toLowerCase()}${u.pathname}`;
  } catch {
    return null;
  }
}
