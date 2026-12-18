import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FurnitureFingerprint } from "../domain";
import type { ImageSimilarityRunner } from "../shortlisting/embedding-client";
import { DEFAULT_MODEL_ID, PROTOCOL, PROTOCOL_VERSION } from "../shortlisting/protocol";
import type { Paths } from "../ui/data";
import { compareSignals, compareUnrotated, relation, type ImageSignals, type PictureRelation, type SignalComparison } from "./image-signals";
import { imageSignals, SIGNALS_VERSION } from "./image-signals";
import { listRecords, ownerDir, withOwnerLock, writeRecord, type IdentityDecision, type Occurrence } from "./store";

/**
 * Deciding whether a newly seen picture is furniture the owner already has.
 *
 * In order of cost and certainty:
 *  1. identical bytes or identical decoded pixels → the same furniture;
 *  2. the same picture re-encoded, resized or cropped (image-signals.ts, strict thresholds) → the same furniture;
 *  3. a picture that merely looks alike → a separate item. When local SigLIP 2 also scores it as very close, the
 *     two are linked as possible duplicates; the customer is never asked to decide.
 *
 * A high SigLIP score alone never merges anything, and neither does a similar analysis: two products can be built
 * the same way and look the same in a photo. When both items have analyses that disagree in structure, the link is
 * recorded as "different despite the look".
 */

export const POSSIBLE_DUPLICATE_SIGLIP = 0.9;

export interface IdentityResult {
  decision: IdentityDecision;
  matched: Occurrence | null;
  comparison: SignalComparison | null;
  /** Items that look alike (similar pictures), best first, with their SigLIP score when one was available. */
  lookalikes: { occurrence: Occurrence; comparison: SignalComparison; siglip: number | null }[];
  siglip: "cached" | "computed" | "not_needed" | "unavailable";
  /** For a same-photograph match: how the copy differs (identical file, same pixels, re-encoded or resized, cropped, turned N°). */
  transform?: string;
  note: string;
}

export function describeTransform(c: SignalComparison): string {
  if (c.exactBytes) return "identical file";
  if (c.exactPixels) return "same pixels, saved differently";
  const parts: string[] = [];
  if (c.rotation) parts.push(`turned ${Math.abs(c.rotation)}°`);
  // A turned copy is compared on its inner part, so its window is narrower by about sin(turn): only more than that is a crop.
  const allowance = c.rotation ? Math.abs(Math.sin((c.rotation * Math.PI) / 180)) + 0.04 : 0.02;
  if (c.alignment.cropped !== "neither" || c.alignment.window.some((v, i) => Math.abs(v - (i < 2 ? 0 : 1)) > allowance)) parts.push("cropped");
  if (!parts.length) parts.push("re-encoded or resized");
  return parts.join(", ");
}

/** Compares a picture with every occurrence the owner has, by signals only (no model). */
export function matchBySignals(candidate: ImageSignals, occurrences: readonly Occurrence[]): { relation: PictureRelation; occurrence: Occurrence; comparison: SignalComparison }[] {
  const out: { relation: PictureRelation; occurrence: Occurrence; comparison: SignalComparison }[] = [];
  for (const o of occurrences) {
    if (o.signals.signalsVersion !== candidate.signalsVersion) continue;
    const c = compareUnrotated(o.signals, candidate);
    const r = relation(c);
    if (r !== "different") out.push({ relation: r, occurrence: o, comparison: c });
  }
  // The (slower) search for a small turn: only for the three closest look-alikes, and only when nothing matched straight.
  if (!out.some((m) => m.relation === "identical" || m.relation === "same_picture")) {
    const close = out.filter((m) => m.relation === "similar").sort((x, y) => y.comparison.correlation - x.comparison.correlation).slice(0, 3);
    for (const m of close) {
      m.comparison = compareSignals(m.occurrence.signals, candidate, m.comparison);
      m.relation = relation(m.comparison);
    }
  }
  const rank = { identical: 0, same_picture: 1, similar: 2, different: 3 } as const;
  return out.sort((a, b) => rank[a.relation] - rank[b.relation] || b.comparison.fineCorrelation - a.comparison.fineCorrelation);
}

export async function resolveIdentity(
  paths: Paths,
  owner: string,
  candidate: { signals: ImageSignals; imagePath: string },
  occurrences: readonly Occurrence[],
  runner: ImageSimilarityRunner | null,
): Promise<IdentityResult> {
  const matches = matchBySignals(candidate.signals, occurrences);
  const top = matches[0];
  if (top && (top.relation === "identical" || top.relation === "same_picture")) {
    return {
      decision: top.relation,
      matched: top.occurrence,
      comparison: top.comparison,
      lookalikes: [],
      siglip: "not_needed",
      transform: describeTransform(top.comparison),
      note: `the same photograph (${describeTransform(top.comparison)})${top.relation === "same_picture" ? `: fine correlation ${top.comparison.fineCorrelation}, largest local difference ${top.comparison.maxCellDifference}, colour difference ${top.comparison.colourDistance}` : ""}`,
    };
  }
  // Look-alikes: one per item, best first; ask local SigLIP 2 (free, cached) how close they are.
  const perItem = new Map<string, (typeof matches)[number]>();
  for (const m of matches) if (!perItem.has(m.occurrence.itemId)) perItem.set(m.occurrence.itemId, m);
  const similar = [...perItem.values()].slice(0, 8);
  let siglip: IdentityResult["siglip"] = similar.length ? "unavailable" : "not_needed";
  const scores = new Map<string, number | null>();
  if (similar.length && runner) {
    const out = await siglipScores(paths, owner, runner, { sha256: candidate.signals.sha256, path: candidate.imagePath }, similar.map((m) => ({ sha256: m.occurrence.image.sha256, path: imageFile(paths, owner, m.occurrence) })));
    siglip = out.source;
    for (const m of similar) scores.set(m.occurrence.occurrenceId, out.scores.get(m.occurrence.image.sha256) ?? null);
  }
  const lookalikes = similar.map((m) => ({ occurrence: m.occurrence, comparison: m.comparison, siglip: scores.get(m.occurrence.occurrenceId) ?? null }));
  const possible = lookalikes.filter((l) => l.siglip !== null && l.siglip >= POSSIBLE_DUPLICATE_SIGLIP);
  return {
    decision: possible.length ? "possible_duplicate" : "new",
    matched: possible[0]?.occurrence ?? null,
    comparison: possible[0]?.comparison ?? null,
    lookalikes,
    siglip,
    note: possible.length
      ? `a different photograph that looks like earlier furniture (SigLIP 2 ${possible[0].siglip!.toFixed(3)}); the same product is not established by a similar look: kept separate and linked as a possible duplicate`
      : lookalikes.length
        ? `similar to earlier pictures but not the same picture${siglip === "unavailable" ? " (no local SigLIP 2 check was possible)" : ""}: new furniture`
        : "new furniture",
  };
}

/**
 * Pictures registered with an older version of the identity signals are given current ones, computed again from
 * their own picture (cheap, local), so earlier furniture keeps being recognised after the signals change.
 */
export async function upgradeSignals(paths: Paths, owner: string): Promise<number> {
  const stale = (await listRecords<Occurrence>(paths, owner, "occurrence")).filter((o) => o.signals.signalsVersion !== SIGNALS_VERSION);
  if (!stale.length) return 0;
  return withOwnerLock(paths, owner, async () => {
    let n = 0;
    for (const o of stale) {
      try {
        o.signals = await imageSignals(new Uint8Array(await readFile(imageFile(paths, owner, o))));
        await writeRecord(paths, owner, "occurrence", o.occurrenceId, o);
        n++;
      } catch {
        // the picture is gone or unreadable: it keeps its old signals (and is no longer matched)
      }
    }
    return n;
  });
}

export const imageFile = (paths: Paths, owner: string, o: Occurrence) => (o.image.path.startsWith("/") ? o.image.path : join(ownerDir(paths, owner), o.image.path));

// ---------------------------------------------------------------- SigLIP 2 pair cache

interface SiglipCacheEntry {
  key: string;
  a: string;
  b: string;
  modelId: string;
  revision: string;
  protocolVersion: number;
  preprocessing: string;
  cosine: number;
  at: string;
}

const cacheFile = (paths: Paths, owner: string) => join(ownerDir(paths, owner), "cache", "siglip-pairs.jsonl");
const pairKey = (a: string, b: string, modelId: string, revision: string) => createHash("sha256").update(JSON.stringify([...[a, b].sort(), modelId, revision, PROTOCOL, PROTOCOL_VERSION])).digest("hex");

async function readCache(paths: Paths, owner: string): Promise<Map<string, SiglipCacheEntry>> {
  const text = await readFile(cacheFile(paths, owner), "utf8").catch(() => "");
  const map = new Map<string, SiglipCacheEntry>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as SiglipCacheEntry;
      map.set(e.key, e);
    } catch {
      // a damaged line is ignored (the pair is computed again)
    }
  }
  return map;
}

/**
 * Cosine similarity of one picture with several others, from local SigLIP 2. Cached per pair of image hashes, model
 * id, model revision and protocol (which fixes the preprocessing); a cached score is reused only for the same model
 * revision the local service reports now.
 */
export async function siglipScores(
  paths: Paths,
  owner: string,
  runner: ImageSimilarityRunner,
  reference: { sha256: string; path: string },
  others: { sha256: string; path: string }[],
): Promise<{ scores: Map<string, number>; source: "cached" | "computed" | "unavailable" }> {
  let revision: string | null = null;
  try {
    const env = await runner.environment({ id: DEFAULT_MODEL_ID, revision: null });
    revision = env.model.cached ? env.model.revision : null;
  } catch {
    revision = null;
  }
  if (!revision) return { scores: new Map(), source: "unavailable" };
  const cache = await readCache(paths, owner);
  const scores = new Map<string, number>();
  const missing = others.filter((o) => {
    const hit = cache.get(pairKey(reference.sha256, o.sha256, DEFAULT_MODEL_ID, revision!));
    if (hit) scores.set(o.sha256, hit.cosine);
    return !hit;
  });
  if (!missing.length) return { scores, source: "cached" };
  try {
    const res = await runner.embed({
      protocol: PROTOCOL,
      protocolVersion: PROTOCOL_VERSION,
      model: { id: DEFAULT_MODEL_ID, revision },
      device: "auto",
      reference: { id: "candidate", path: reference.path, sha256: reference.sha256 },
      groups: missing.map((o, i) => ({ id: `g${i}`, images: [{ ref: `g${i}`, path: o.path, sha256: o.sha256 }] })),
    });
    const preprocessing = createHash("sha256").update(JSON.stringify(res.preprocessing)).digest("hex").slice(0, 16);
    const lines: string[] = [];
    for (const g of res.groups) {
      if (g.status !== "embedded") continue;
      const o = missing[Number(g.id.slice(1))];
      scores.set(o.sha256, g.embeddingCosineSimilarity);
      lines.push(JSON.stringify({ key: pairKey(reference.sha256, o.sha256, res.model.id, res.model.revision), a: reference.sha256, b: o.sha256, modelId: res.model.id, revision: res.model.revision, protocolVersion: PROTOCOL_VERSION, preprocessing, cosine: g.embeddingCosineSimilarity, at: new Date().toISOString() } satisfies SiglipCacheEntry));
    }
    await mkdir(join(cacheFile(paths, owner), ".."), { recursive: true });
    if (lines.length) await appendFile(cacheFile(paths, owner), `${lines.join("\n")}\n`);
    return { scores, source: "computed" };
  } catch {
    return { scores, source: scores.size ? "cached" : "unavailable" };
  }
}

// ---------------------------------------------------------------- structure

/**
 * Whether two analyses describe differently built furniture. Only clear, observed disagreements count: a different
 * category or subtype, or an observed count (legs, drawers, seats …) or presence (arms) that differs.
 */
export function structuralDifferences(a: FurnitureFingerprint, b: FurnitureFingerprint): string[] {
  const out: string[] = [];
  const norm = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[_-]+/g, " ").trim();
  if (norm(a.category) && norm(b.category) && norm(a.category) !== norm(b.category)) out.push(`category ${a.category} vs ${b.category}`);
  if (norm(a.subtype) && norm(b.subtype) && norm(a.subtype) !== norm(b.subtype)) out.push(`type ${a.subtype} vs ${b.subtype}`);
  const observed = (fp: FurnitureFingerprint) => {
    const m = new Map<string, string>();
    for (const f of [...fp.structure, ...fp.distinctiveFeatures]) if (f.certainty === "observed" && f.value) m.set(norm(f.attribute), norm(f.value));
    return m;
  };
  const oa = observed(a), ob = observed(b);
  for (const [attr, va] of oa) {
    const vb = ob.get(attr);
    if (vb === undefined) continue;
    const na = /\b(\d+)\b/.exec(va)?.[1], nb = /\b(\d+)\b/.exec(vb)?.[1];
    const presence = (v: string) => (/\b(no|none|without|absent)\b/.test(v) ? "absent" : /\b(yes|present|with)\b/.test(v) ? "present" : null);
    if ((/count|number/.test(attr) || na || nb) && na && nb && na !== nb) out.push(`${attr}: ${va} vs ${vb}`);
    else if (presence(va) && presence(vb) && presence(va) !== presence(vb)) out.push(`${attr}: ${va} vs ${vb}`);
  }
  return out;
}
