import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic } from "../discovery/providers/apify/run-journal";
import type { SourcingEntry } from "../orchestration/assemble";
import type { Paths } from "../ui/data";
import { ownerDir, withOwnerLock } from "./store";

/**
 * Supplier offers, kept apart from stable visual intelligence (analyses,
 * embeddings, Sol assessments). An offer changes over time, so it is stored
 * as append-only snapshots with the date the marketplace data was observed
 * ("as of"). A new snapshot never replaces an earlier one, and the same
 * observation recorded twice is one snapshot, not two.
 *
 * Freshness is decided per kind of field, from the owner's policy:
 * supplier relationship 90 days, minimum order and availability 30 days,
 * listed prices 14 days. A stale field is shown with its as-of date and is
 * refreshed only from an authorized source; there is none yet, so a refresh
 * is recorded as deferred and nothing is requested.
 */

export interface FreshnessPolicy {
  supplierDays: number;
  moqDays: number;
  priceDays: number;
}

export function freshnessPolicy(env: Record<string, string | undefined> = process.env): FreshnessPolicy {
  const days = (name: string, fallback: number) => {
    const n = Number(env[name]?.trim());
    return env[name]?.trim() && Number.isInteger(n) && n > 0 && n <= 3650 ? n : fallback;
  };
  return { supplierDays: days("VFSA_FRESHNESS_SUPPLIER_DAYS", 90), moqDays: days("VFSA_FRESHNESS_MOQ_DAYS", 30), priceDays: days("VFSA_FRESHNESS_PRICE_DAYS", 14) };
}

export interface OfferSnapshot {
  snapshotId: string;
  /** When the marketplace data was observed (the source record's capture time). */
  asOf: string;
  recordedAt: string;
  source: { kind: "saved_record" | "authorized_provider"; reference: string };
  supplier: { name: string; profileUrl: string | null; location: string | null } | null;
  minimumOrder: { quantity: number; unit: string | null } | null;
  availability: string | null;
  price: { min: number; max: number | null; currency: string | null; unit: string | null } | null;
  priceTiers: { minQuantity: number; maxQuantity: number | null; price: number; currency: string | null }[] | null;
  contentHash: string;
}

export interface ProductOffers {
  recordType: "product_offers";
  schemaVersion: 1;
  ownerId: string;
  productId: string;
  listingUrl: string;
  title: string;
  snapshots: OfferSnapshot[];
}

const offersFile = (paths: Paths, owner: string, productId: string) => join(ownerDir(paths, owner), "offers", `${productId.replace(/[^0-9A-Za-z_-]/g, "_")}.json`);

export async function readOffers(paths: Paths, owner: string, productId: string): Promise<ProductOffers | null> {
  try {
    const v = JSON.parse(await readFile(offersFile(paths, owner, productId), "utf8")) as ProductOffers;
    return v.ownerId === owner ? v : null;
  } catch {
    return null;
  }
}

/** The observation a sourcing result holds for one product, as a snapshot (null without a marketplace product id). */
export function snapshotFromEntry(e: SourcingEntry, reference: string): Omit<OfferSnapshot, "snapshotId" | "recordedAt"> | null {
  if (!e.marketplaceProductId) return null;
  const body = {
    asOf: e.provenance.capturedAt,
    source: { kind: e.provenance.providerAccess === "official_api" ? ("authorized_provider" as const) : ("saved_record" as const), reference },
    supplier: e.supplier ? { name: e.supplier.name, profileUrl: e.supplier.profileUrl, location: e.supplier.location } : null,
    minimumOrder: e.product.minimumOrder,
    availability: null,
    price: e.product.price,
    priceTiers: e.product.priceTiers?.map((t) => ({ minQuantity: t.minQuantity, maxQuantity: t.maxQuantity ?? null, price: t.price, currency: t.currency ?? null })) ?? null,
  };
  return { ...body, contentHash: createHash("sha256").update(JSON.stringify({ ...body, source: body.source.kind })).digest("hex").slice(0, 24) };
}

/** Records an observation unless the same one is already recorded. */
export async function recordOffer(paths: Paths, owner: string, product: { productId: string; listingUrl: string; title: string }, snap: Omit<OfferSnapshot, "snapshotId" | "recordedAt">, now = new Date()): Promise<"recorded" | "unchanged"> {
  return withOwnerLock(paths, owner, async () => {
    const current = (await readOffers(paths, owner, product.productId)) ?? { recordType: "product_offers" as const, schemaVersion: 1 as const, ownerId: owner, productId: product.productId, listingUrl: product.listingUrl, title: product.title, snapshots: [] };
    if (current.snapshots.some((s) => s.contentHash === snap.contentHash)) return "unchanged";
    current.snapshots.push({ ...snap, snapshotId: `ofs-${current.snapshots.length + 1}-${snap.contentHash.slice(0, 8)}`, recordedAt: now.toISOString() });
    current.snapshots.sort((a, b) => a.asOf.localeCompare(b.asOf));
    await writeJsonAtomic(offersFile(paths, owner, product.productId), current);
    return "recorded";
  });
}

export interface FieldState<T> {
  value: T | null;
  asOf: string | null;
  ageDays: number | null;
  policyDays: number;
  fresh: boolean;
}

export interface CurrentOffer {
  supplier: FieldState<OfferSnapshot["supplier"]>;
  minimumOrder: FieldState<OfferSnapshot["minimumOrder"]>;
  availability: FieldState<string>;
  price: FieldState<OfferSnapshot["price"]>;
  stale: ("supplier" | "minimumOrder" | "availability" | "price")[];
}

/** The latest observed value of each kind of field, with its own as-of date and freshness. */
export function currentOffer(offers: ProductOffers | null, now: Date, policy: FreshnessPolicy): CurrentOffer {
  const latest = <K extends "supplier" | "minimumOrder" | "availability" | "price">(k: K, days: number): FieldState<NonNullable<OfferSnapshot[K]>> => {
    const s = [...(offers?.snapshots ?? [])].reverse().find((x) => x[k] !== null && x[k] !== undefined);
    if (!s) return { value: null, asOf: null, ageDays: null, policyDays: days, fresh: false };
    const age = Math.floor((now.getTime() - Date.parse(s.asOf)) / 86_400_000);
    return { value: s[k] as NonNullable<OfferSnapshot[K]>, asOf: s.asOf, ageDays: age, policyDays: days, fresh: age <= days };
  };
  const out = {
    supplier: latest("supplier", policy.supplierDays),
    minimumOrder: latest("minimumOrder", policy.moqDays),
    availability: latest("availability", policy.moqDays),
    price: latest("price", policy.priceDays),
  };
  const stale = (["supplier", "minimumOrder", "availability", "price"] as const).filter((k) => out[k].value !== null && !out[k].fresh);
  return { ...out, stale };
}

/**
 * Refreshing stale fields needs an authorized source that returns them. None is connected (live providers fail
 * closed: discovery/authorization.ts), so this records nothing new and requests nothing; the caller reports the
 * fields as deferred.
 */
export function refreshAvailable(): { available: false; reason: string } {
  return { available: false, reason: "no authorized marketplace source is connected; stale fields are shown with their as-of dates" };
}
