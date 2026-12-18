import { join } from "node:path";
import { listAutonomousRuns, type WaitingReason } from "../autonomous/run";
import type { SourcingEntry } from "../orchestration/assemble";
import { getRun, type Paths } from "../ui/data";
import { loadSavedFingerprint } from "../understanding/saved/saved-fingerprint";
import { EMPTY_FILTER } from "./conversation";
import { currentOffer, freshnessPolicy, readOffers, type FieldState } from "./offers";
import { listRecords, readRecord, type Conversation, type FurnitureItem, type IngestionJob, type ItemJob, type Occurrence, type ResultFilter, type SourceDocument } from "./store";

/**
 * What the conversation page shows, built only from persisted records: the
 * messages, the uploaded documents, each ingestion job's real progress (from
 * its journal, no estimated percentages), and one card per piece of furniture
 * with its recommendations, each offer field with its own as-of date and
 * freshness. Reads files only; never starts work.
 */

export interface DocChip {
  documentId: string;
  name: string;
  kind: SourceDocument["kind"];
  pages: number | null;
  rejected: string | null;
  previews: string[];
}

export interface ProductCard {
  listingId: string;
  productId: string | null;
  title: string;
  listingUrl: string;
  imageUrl: string | null;
  supplier: { name: string; asOf: string | null; fresh: boolean } | null;
  price: { text: string; min: number; currency: string | null; asOf: string | null; fresh: boolean; ageDays: number | null } | null;
  moq: { text: string; quantity: number; asOf: string | null; fresh: boolean } | null;
  verdict: { kind: "verified"; index: number | null; classification: string | null } | { kind: "visual"; rank: number | null } | { kind: "no_photo" };
}

export interface ItemCard {
  itemId: string;
  caseId: string | null;
  title: string;
  category: string | null;
  thumbnailUrl: string | null;
  seenIn: { documentName: string; page: number | null; at: string; here: boolean }[];
  seenBefore: string | null;
  state: "working" | "waiting" | "ready" | "failed";
  stateText: string;
  resultsHref: string | null;
  products: ProductCard[];
  totalProducts: number;
  hiddenByFilter: number;
  possibleDuplicateOf: string[];
  differentFrom: string[];
}

export interface JobView {
  ingestionId: string;
  createdAt: string;
  state: IngestionJob["state"];
  pictures: number;
  done: number;
  failed: number;
  skipped: number;
  steps: { key: string; label: string; state: ItemJob["state"]; detail: string }[];
  lastEvent: string | null;
}

export interface ConversationView {
  conversationId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: (Conversation["messages"][number] & { documents?: DocChip[] })[];
  jobs: JobView[];
  items: ItemCard[];
  filter: ResultFilter | null;
  working: boolean;
}

export const occurrenceImageUrl = (occurrenceId: string) => `/api/sourcing/registry/image/${occurrenceId}`;
const resultsHref = (caseId: string, runId: string) => `/sourcing/results/${caseId}/${runId}`;

/** Plain words for why a piece of furniture is waiting (the developer views keep the technical reason). */
const WAITING_TEXT: Record<WaitingReason, string> = {
  analysis_off: "Waiting: automatic photo analysis is switched off on this computer, so this piece can't be sourced yet.",
  analysis_limit: "Waiting: this upload reached the number of photo analyses allowed at a time on this computer.",
  analysis_in_progress: "Analysing the photo…",
  analysis_unavailable: "Waiting: photo analysis isn't available on this computer right now.",
  no_furniture: "No furniture was recognised in this picture.",
  analysis_unsuccessful: "The photo's analysis didn't finish; it isn't repeated automatically.",
  same_photo: "This photo was sent before; its earlier results are used.",
};

function seenBeforeText(o: Occurrence): string {
  if (o.source.kind === "legacy_reference") return "Recognised: you had this furniture analysed before. Its analysis and comparisons are reused.";
  return `Seen before in ${o.source.documentName}${o.source.page ? `, page ${o.source.page}` : ""} (${o.createdAt.slice(0, 10)}); its analysis and comparisons are reused.`;
}

const STEP_LABEL: Record<ItemJob["state"], string> = { pending: "Waiting", identity: "Checking if seen before", processing: "Finding similar products", done: "Done", failed: "Couldn't finish", skipped: "Skipped" };

function money(n: number, currency: string | null) {
  return `${currency ? `${currency} ` : ""}${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

async function title(paths: Paths, caseId: string | null): Promise<{ title: string; category: string | null }> {
  if (!caseId) return { title: "Furniture", category: null };
  try {
    const fp = (await loadSavedFingerprint(join(paths.predictions, `${caseId}.json`), caseId)).fingerprint;
    const cap = (s: string) => s.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
    return { title: fp.subtype ? cap(fp.subtype) : cap(fp.category), category: `${fp.category} ${fp.subtype ?? ""}`.toLowerCase() };
  } catch {
    return { title: "Furniture (not analysed yet)", category: null };
  }
}

function productCard(e: SourcingEntry, caseId: string, runId: string, offer: ReturnType<typeof currentOffer> | null): ProductCard {
  const p = offer?.price.value ?? e.product.price;
  const m = offer?.minimumOrder.value ?? e.product.minimumOrder;
  const fs = <T,>(s: FieldState<T> | undefined) => ({ asOf: s?.asOf ?? e.provenance.capturedAt ?? null, fresh: s ? s.fresh : false, ageDays: s?.ageDays ?? null });
  return {
    listingId: e.listingId,
    productId: e.marketplaceProductId,
    title: e.title,
    listingUrl: e.listingUrl,
    imageUrl: e.imageEvidence.image ? `/api/sourcing/evidence/candidate/${caseId}/${runId}/${e.listingId}` : null,
    supplier: (offer?.supplier.value ?? e.supplier) ? { name: (offer?.supplier.value ?? e.supplier)!.name, ...fs(offer?.supplier) } : null,
    price: p ? { text: `${money(p.min, p.currency)}${p.max != null && p.max !== p.min ? `–${money(p.max, null)}` : ""}${p.unit ? ` per ${p.unit}` : ""}`, min: p.min, currency: p.currency, ...fs(offer?.price) } : null,
    moq: m ? { text: `${m.quantity.toLocaleString("en-US")} ${m.unit ?? ""}`.trim(), quantity: m.quantity, ...fs(offer?.minimumOrder) } : null,
    verdict:
      e.verification.status === "reused" && e.verification.designSimilarityIndex !== null
        ? { kind: "verified", index: e.verification.designSimilarityIndex, classification: e.verification.classification }
        : e.imageEvidence.image
          ? { kind: "visual", rank: e.retrieval.siglipRank }
          : { kind: "no_photo" },
  };
}

function applyFilter(cards: ProductCard[], f: ResultFilter | null): ProductCard[] {
  if (!f) return cards;
  let out = cards.filter((c) => {
    if (f.verifiedOnly && c.verdict.kind !== "verified") return false;
    if (f.maxMoq !== null && (!c.moq || c.moq.quantity > f.maxMoq)) return false;
    if (f.maxPrice !== null) {
      if (!c.price || c.price.min > f.maxPrice) return false;
      if (f.currency && c.price.currency !== f.currency) return false;
    }
    return true;
  });
  if (f.sort === "price") out = [...out].sort((a, b) => (a.price?.min ?? Infinity) - (b.price?.min ?? Infinity));
  if (f.sort === "moq") out = [...out].sort((a, b) => (a.moq?.quantity ?? Infinity) - (b.moq?.quantity ?? Infinity));
  return out;
}

export async function conversationView(paths: Paths, owner: string, conversationId: string, now = new Date(), env: Record<string, string | undefined> = process.env): Promise<ConversationView | null> {
  const c = await readRecord<Conversation>(paths, owner, "conversation", conversationId).catch(() => null);
  if (!c) return null;
  const policy = freshnessPolicy(env);
  const [documents, jobs, occurrences, items] = await Promise.all([
    listRecords<SourceDocument>(paths, owner, "document"),
    listRecords<IngestionJob>(paths, owner, "ingestion"),
    listRecords<Occurrence>(paths, owner, "occurrence"),
    listRecords<FurnitureItem>(paths, owner, "item"),
  ]);
  const myJobs = jobs.filter((j) => j.conversationId === conversationId);
  const docById = new Map(documents.map((d) => [d.documentId, d]));
  const occById = new Map(occurrences.map((o) => [o.occurrenceId, o]));
  const itemById = new Map(items.map((i) => [i.itemId, i]));

  const chip = (id: string): DocChip | null => {
    const d = docById.get(id);
    if (!d) return null;
    const previews = occurrences.filter((o) => o.documentId === id).slice(0, 6).map((o) => occurrenceImageUrl(o.occurrenceId));
    return { documentId: id, name: d.name, kind: d.kind, pages: d.pages, rejected: d.rejected, previews };
  };
  const messages = c.messages.map((m) => (m.documentIds ? { ...m, documents: m.documentIds.map(chip).filter((x): x is DocChip => x !== null) } : m));

  const jobViews: JobView[] = myJobs.map((j) => ({
    ingestionId: j.ingestionId,
    createdAt: j.createdAt,
    state: j.state,
    pictures: j.items.length,
    done: j.items.filter((i) => i.state === "done").length,
    failed: j.items.filter((i) => i.state === "failed").length,
    skipped: j.items.filter((i) => i.state === "skipped").length,
    steps: j.items.map((i) => {
      const d = docById.get(i.documentId);
      const where = `${d?.name ?? "file"}${i.page ? `, page ${i.page}` : ""}`;
      const op = i.state === "done" ? (i.decision === "identical" || i.decision === "same_picture" ? "seen before: earlier work reused" : i.operations.analysis === "deferred" ? i.detail ?? "waiting for analysis" : "results ready") : i.detail ?? "";
      return { key: i.key, label: `${where}: ${STEP_LABEL[i.state]}`, state: i.state, detail: op };
    }),
    lastEvent: j.events.at(-1)?.detail ?? null,
  }));

  // One card per piece of furniture in this conversation, in order of first appearance.
  const order: string[] = [];
  const itemJobs = new Map<string, ItemJob>();
  for (const j of myJobs) for (const i of j.items) if (i.itemId) {
    if (!order.includes(i.itemId)) order.push(i.itemId);
    itemJobs.set(i.itemId, i);
  }
  const filter = c.activeFilter;
  const cards: ItemCard[] = [];
  for (const itemId of order) {
    const it = itemById.get(itemId);
    if (!it) continue;
    const job = itemJobs.get(itemId)!;
    const t = await title(paths, it.caseId);
    if (filter?.category && !(t.category ?? "").includes(filter.category)) continue;
    const occs = it.occurrenceIds.map((id) => occById.get(id)).filter((o): o is Occurrence => !!o);
    const here = occs.filter((o) => o.conversationId === conversationId);
    const earlier = occs.filter((o) => o.conversationId !== conversationId || !myJobs.some((j) => j.ingestionId === o.ingestionId));
    const runs = it.caseId ? await listAutonomousRuns(paths, it.caseId) : [];
    const latest = runs.at(-1) ?? null;
    const resultRunId = latest?.resultRunId ?? job.resultRunId ?? null;
    const result = it.caseId && resultRunId ? (await getRun(paths, it.caseId, resultRunId))?.result ?? null : null;
    let products: ProductCard[] = [];
    if (result && it.caseId) {
      const entries = [...result.verified.sort((a, b) => (b.verification.designSimilarityIndex ?? 0) - (a.verification.designSimilarityIndex ?? 0)), ...result.abstained, ...result.unverified.sort((a, b) => (a.retrieval.siglipRank ?? Infinity) - (b.retrieval.siglipRank ?? Infinity))];
      for (const e of entries) products.push(productCard(e, it.caseId, result.runId, e.marketplaceProductId ? currentOffer(await readOffers(paths, owner, e.marketplaceProductId), now, policy) : null));
    }
    const total = products.length;
    products = applyFilter(products, filter);
    const working = job.state === "pending" || job.state === "identity" || job.state === "processing" || latest?.status === "running";
    const waiting = !working && (latest?.status === "waiting" || job.operations.analysis === "deferred");
    const failed = !working && !waiting && job.state === "failed";
    const rep = occById.get(it.representativeOccurrenceId) ?? here[0] ?? occs[0];
    cards.push({
      itemId,
      caseId: it.caseId,
      title: t.title,
      category: t.category,
      thumbnailUrl: (here[0] ?? rep) ? occurrenceImageUrl((here[0] ?? rep).occurrenceId) : null,
      seenIn: occs.map((o) => ({ documentName: o.source.kind === "legacy_reference" ? "analysed earlier" : o.source.documentName, page: o.source.page, at: o.createdAt, here: o.conversationId === conversationId })),
      seenBefore: earlier.length && here.length ? seenBeforeText(earlier[0]) : null,
      state: working ? "working" : waiting ? "waiting" : failed ? "failed" : "ready",
      stateText: working ? "Finding similar products…" : waiting ? WAITING_TEXT[latest?.waiting?.reason ?? "analysis_off"] : failed ? job.detail ?? "This item couldn't be processed." : total ? `${total} product${total === 1 ? "" : "s"} compared` : "No matching products saved yet.",
      resultsHref: it.caseId && result ? resultsHref(it.caseId, result.runId) : null,
      products: products.slice(0, 4),
      totalProducts: total,
      hiddenByFilter: total - products.length,
      possibleDuplicateOf: it.possibleDuplicates.map((p) => p.itemId),
      differentFrom: it.differentDespiteLook.map((p) => p.itemId),
    });
  }
  return {
    conversationId,
    title: c.title,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    messages,
    jobs: jobViews,
    items: cards,
    filter: filter && JSON.stringify(filter) !== JSON.stringify(EMPTY_FILTER) ? filter : null,
    working: myJobs.some((j) => j.state !== "finished"),
  };
}

export interface ConversationSummary {
  conversationId: string;
  title: string;
  updatedAt: string;
  documents: number;
  furniture: number;
  previews: string[];
  working: boolean;
}

export async function listConversations(paths: Paths, owner: string): Promise<ConversationSummary[]> {
  const [cs, jobs, occs] = await Promise.all([listRecords<Conversation>(paths, owner, "conversation"), listRecords<IngestionJob>(paths, owner, "ingestion"), listRecords<Occurrence>(paths, owner, "occurrence")]);
  return cs
    .map((c) => {
      const mine = occs.filter((o) => o.conversationId === c.conversationId);
      return {
        conversationId: c.conversationId,
        title: c.title,
        updatedAt: c.updatedAt,
        documents: c.messages.reduce((n, m) => n + (m.documentIds?.length ?? 0), 0),
        furniture: new Set(mine.map((o) => o.itemId)).size,
        previews: mine.slice(0, 4).map((o) => occurrenceImageUrl(o.occurrenceId)),
        working: jobs.some((j) => j.conversationId === c.conversationId && j.state !== "finished"),
      };
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
