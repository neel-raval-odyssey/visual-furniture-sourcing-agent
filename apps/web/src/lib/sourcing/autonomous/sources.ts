import { join, relative } from "node:path";
import { checkSourceEligibility, loadAccessRecord, PROVIDERS } from "../discovery/authorization";
import { loadCatalogue, selectFromCatalogue } from "../discovery/providers/local-catalogue/catalogue";
import type { Paths } from "../ui/data";
import { catalogueSources } from "../ui/discovery/catalogue-search";
import { canonicalListingUrl, type DiscoveredListing, type DiscoveryOutcome, type DiscoverySource, type EvidenceDocument } from "./evidence";
import type { SavedRecord } from "./extractors";

/**
 * Discovery sources for the autonomous workflow.
 *
 * - Local replay: product records already saved in this project (the local
 *   catalogue). It sends nothing anywhere; it is replay, not live discovery.
 * - Live providers: every provider this code base knows, each checked against
 *   the project's provider authorization before anything could be sent. None
 *   currently passes (AGENTS.md allows only an official API or an approved
 *   partner), so each reports why it is unavailable and makes no request.
 */

export function localReplaySource(paths: Paths): DiscoverySource {
  return {
    id: "local-replay",
    mode: "replay",
    label: "Product records saved on this computer (replay; no marketplace request)",
    async discover(request): Promise<DiscoveryOutcome> {
      const load = await loadCatalogue(catalogueSources(paths), "live");
      const selection = selectFromCatalogue(load, request.fingerprint, request.maxListings);
      const listings: DiscoveredListing[] = [];
      for (const m of selection.matches) {
        if (m.decision !== "selected") continue;
        const canonical = canonicalListingUrl(m.listingUrl);
        const manifest = load.manifests.find((x) => x.file === m.origin.manifest || relative(paths.root, x.file) === m.origin.manifest || x.file.endsWith(m.origin.manifest));
        const candidate = manifest?.manifest.candidates[m.origin.index];
        if (!canonical || !manifest || !candidate) continue;
        const supplier = candidate.supplierRef ? manifest.manifest.suppliers.find((s) => s.ref === candidate.supplierRef) ?? null : null;
        const record: SavedRecord = {
          manifest: relative(paths.root, manifest.file),
          index: m.origin.index,
          candidate,
          supplier,
          localPhoto: null,
        };
        const doc: EvidenceDocument = {
          documentId: `${record.manifest}#candidates[${m.origin.index}]`,
          kind: "structured_record",
          acquisition: "saved_record",
          listingUrl: canonical.url,
          retrievedAt: candidate.capturedAt ?? m.origin.capturedAt,
          content: record,
        };
        listings.push({ marketplaceProductId: canonical.id, listingUrl: canonical.url, evidence: [doc], foundBy: `saved catalogue: ${m.reason}` });
      }
      const skipped = selection.matches.filter((m) => m.decision !== "selected").length;
      return { status: "ok", listings, detail: `${listings.length} saved product record(s) of a matching furniture type (${skipped} other record(s) not selected)` };
    },
  };
}

/** One source per known live provider; each fails closed unless the project's authorization allows it. */
export async function liveProviderSources(paths: Paths, env: Record<string, string | undefined>): Promise<DiscoverySource[]> {
  const access = await loadAccessRecord(join(paths.root, "evals/local/marketplace-access.json"));
  return Object.values(PROVIDERS).map((provider) => ({
    id: provider.id,
    mode: "live" as const,
    label: provider.label,
    async discover(): Promise<DiscoveryOutcome> {
      const mode = provider.modes.includes("image") ? "image" : "keyword";
      const eligibility = checkSourceEligibility({ providerId: provider.id, mode, env, access });
      if (!eligibility.eligible) return { status: "unavailable", reason: eligibility.blocker ?? "not authorized" };
      // An eligible provider still runs through its own adapter, journal and cost caps (ui/discovery/automatic-search.ts);
      // connecting it here is the remaining step once an authorization exists.
      return { status: "unavailable", reason: "authorized, but not yet connected to the autonomous workflow" };
    },
  }));
}
