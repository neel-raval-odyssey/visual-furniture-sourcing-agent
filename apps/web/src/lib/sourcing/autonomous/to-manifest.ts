import { candidateManifestSchema, type CandidateManifest } from "../discovery/curated/manifest";
import type { NormalizedProduct } from "./evidence";

/**
 * Normalised products → the existing candidate-manifest contract, so products
 * from an authorized live source enter the same image, SigLIP 2, Sol and
 * result path as every other candidate set. Withheld (null) values are left
 * out, never filled; the manifest schema validates the result.
 *
 * Only for an authorized provider's results: the manifest says "captured by a
 * provider API". Replayed saved records already have their own manifests and
 * are never re-labelled as a new capture, and hand-written fixtures are refused.
 */
export function toCandidateManifest(
  products: readonly NormalizedProduct[],
  meta: {
    caseId: string;
    referenceImageId: string;
    fingerprintId: string;
    capturedAt: string;
    provider: { providerId: string; service: string; source: string; access: "official_api"; runId: string; startedAt: string | null; finishedAt: string | null };
  },
): CandidateManifest {
  for (const p of products) {
    if (!p.sources.length || p.sources.some((s) => s.acquisition !== "authorized_provider" && s.acquisition !== "authorized_page_snapshot")) {
      throw new Error(`Product ${p.marketplaceProductId} has evidence that is not from an authorized provider; it cannot be recorded as a provider capture.`);
    }
  }
  const suppliers: CandidateManifest["suppliers"] = [];
  const supplierRef = (p: NormalizedProduct): string | undefined => {
    const name = p.supplierName.value;
    if (!name) return undefined;
    const profileUrl = p.supplierProfileUrl.value;
    const existing = suppliers.find((s) => (profileUrl && s.profileUrl === profileUrl) || (!profileUrl && s.name === name));
    if (existing) return existing.ref;
    const ref = `s${suppliers.length + 1}`;
    suppliers.push({ ref, name, ...(profileUrl ? { profileUrl } : {}), ...(p.supplierLocation.value ? { location: p.supplierLocation.value } : {}) });
    return ref;
  };
  const candidates = products.map((p) => {
    const tiers = p.priceTiers.value;
    const unit = tiers?.find((t) => t.unit)?.unit ?? p.minimumOrder.value?.unit ?? null;
    const attributes: Record<string, string> = { ...(p.attributes.value ?? {}) };
    if (p.samplePrice.value) attributes.samplePrice = `${p.samplePrice.value.currency ?? "currency not stated"} ${p.samplePrice.value.price}${p.samplePrice.value.unit ? ` per ${p.samplePrice.value.unit}` : ""} (sample, as displayed)`;
    const ref = supplierRef(p);
    return {
      listingUrl: p.listingUrl,
      marketplaceProductId: p.marketplaceProductId,
      title: p.title.value ?? `Alibaba.com product ${p.marketplaceProductId}`,
      ...(p.category.value ? { category: p.category.value } : {}),
      images: (p.images.value ?? []).filter((i) => !i.url.startsWith("local:")).map((i) => ({ url: i.url, role: i.role })),
      ...(Object.keys(attributes).length ? { attributes } : {}),
      ...(tiers?.length
        ? {
            price: { min: Math.min(...tiers.map((t) => t.price)), max: Math.max(...tiers.map((t) => t.price)), currency: tiers[0].currency, unit },
            priceTiers: tiers.map((t) => ({ minQuantity: t.minQuantity, maxQuantity: t.maxQuantity, price: t.price, currency: t.currency })),
          }
        : {}),
      ...(p.minimumOrder.value ? { minimumOrder: { quantity: p.minimumOrder.value.quantity, unit: p.minimumOrder.value.unit } } : {}),
      ...(ref ? { supplierRef: ref } : {}),
      capturedAt: p.sources[0]?.retrievedAt ?? meta.capturedAt,
      discoverySources: [{ mode: "image" as const, providerRunId: meta.provider.runId, query: null, position: null, sponsored: null }],
    };
  });
  return candidateManifestSchema.parse({
    manifestType: "alibaba_candidate_manifest",
    schemaVersion: 1,
    dataSource: "live",
    caseId: meta.caseId,
    referenceImageId: meta.referenceImageId,
    fingerprintId: meta.fingerprintId,
    capture: {
      status: "completed",
      method: "provider_api",
      capturedAt: meta.capturedAt,
      tools: ["provider_image_search"],
      queriesTyped: [],
      provider: {
        providerId: meta.provider.providerId,
        service: meta.provider.service,
        source: meta.provider.source,
        access: meta.provider.access,
        runs: [{ mode: "image", providerRunId: meta.provider.runId, status: "succeeded", startedAt: meta.provider.startedAt, finishedAt: meta.provider.finishedAt, chargedUsd: null }],
      },
    },
    suppliers,
    candidates,
  });
}
