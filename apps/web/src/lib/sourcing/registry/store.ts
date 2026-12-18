import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic } from "../discovery/providers/apify/run-journal";
import { withFileLock } from "../ui/analysis/register";
import type { Paths } from "../ui/data";
import type { ImageSignals } from "./image-signals";

/**
 * Persistent Furniture Registry: one canonical record per piece of furniture,
 * independent of the catalogue, conversation or upload it came from, with
 * every original occurrence (document, page, region, image hash, history)
 * kept separately and traceable.
 *
 * Storage: evals/local/registry/owners/<owner>/ (git-ignored, local). Every
 * record carries its owner, every read checks it, and identity matching never
 * looks outside the owner's own records.
 */

export const OWNER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const REGISTRY_ID = /^(fur|occ|doc|cnv|ing|msg)-[0-9]{8}-[0-9a-f]{12}$/;

export class OwnershipError extends Error {}

/** The owner whose data this server serves (a local single-user tool until an access-control layer exists). */
export function currentOwner(env: Record<string, string | undefined> = process.env): string {
  const o = env.VFSA_OWNER_ID?.trim() || "local";
  if (!OWNER_ID.test(o)) throw new OwnershipError("VFSA_OWNER_ID must be lower-case letters, digits and hyphens");
  return o;
}

export const newId = (prefix: "fur" | "occ" | "doc" | "cnv" | "ing" | "msg", now = new Date()) => `${prefix}-${now.toISOString().slice(0, 10).replace(/-/g, "")}-${randomUUID().replace(/-/g, "").slice(0, 12)}`;

export function ownerDir(paths: Paths, owner: string): string {
  if (!OWNER_ID.test(owner)) throw new OwnershipError("invalid owner");
  return join(paths.registry, "owners", owner);
}

const KIND_DIR = { item: "items", occurrence: "occurrences", document: "documents", conversation: "conversations", ingestion: "ingestions" } as const;
type Kind = keyof typeof KIND_DIR;

export function recordPath(paths: Paths, owner: string, kind: Kind, id: string): string {
  if (!REGISTRY_ID.test(id)) throw new OwnershipError("invalid record id");
  return kind === "document" || kind === "ingestion" ? join(ownerDir(paths, owner), KIND_DIR[kind], id, "record.json") : join(ownerDir(paths, owner), KIND_DIR[kind], `${id}.json`);
}

export async function readRecord<T extends { ownerId: string }>(paths: Paths, owner: string, kind: Kind, id: string): Promise<T | null> {
  let text: string;
  try {
    text = await readFile(recordPath(paths, owner, kind, id), "utf8");
  } catch {
    return null;
  }
  const v = JSON.parse(text) as T;
  if (v.ownerId !== owner) throw new OwnershipError(`${kind} ${id} does not belong to this owner`);
  return v;
}

export async function writeRecord<T extends { ownerId: string }>(paths: Paths, owner: string, kind: Kind, id: string, value: T): Promise<void> {
  if (value.ownerId !== owner) throw new OwnershipError("a record can only be written for its own owner");
  await writeJsonAtomic(recordPath(paths, owner, kind, id), value);
}

export async function listRecords<T extends { ownerId: string }>(paths: Paths, owner: string, kind: Kind): Promise<T[]> {
  const dir = join(ownerDir(paths, owner), KIND_DIR[kind]);
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: T[] = [];
  for (const n of names.sort()) {
    const id = n.replace(/\.json$/, "");
    if (!REGISTRY_ID.test(id)) continue;
    const r = await readRecord<T>(paths, owner, kind, id).catch(() => null);
    if (r) out.push(r);
  }
  return out;
}

/** The owner's registry mutex (short critical sections: identity decisions, request de-duplication). */
export async function withOwnerLock<T>(paths: Paths, owner: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(ownerDir(paths, owner), { recursive: true });
  return withFileLock(join(ownerDir(paths, owner), "registry"), fn, 30_000);
}

export async function writeBytes(path: string, bytes: Uint8Array): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, bytes, { flag: "w" });
}

// ---------------------------------------------------------------- records

export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SourceDocument {
  recordType: "source_document";
  schemaVersion: 1;
  documentId: string;
  ownerId: string;
  conversationId: string | null;
  ingestionId: string | null;
  kind: "photo" | "pdf" | "legacy_reference";
  name: string;
  sha256: string;
  bytes: number;
  /** File stored under documents/<id>/, or the legacy reference's own path. */
  storedAs: string;
  uploadedAt: string;
  pages: number | null;
  extraction: { candidates: number; skipped: { page: number | null; reason: string }[]; problems: string[] } | null;
  rejected: string | null;
}

export type IdentityDecision =
  | "new"
  | "identical" // same bytes or same decoded pixels
  | "same_picture" // re-encoded, resized or cropped copy of the same picture
  | "possible_duplicate"; // looks alike; kept separate and linked

export interface Occurrence {
  recordType: "furniture_occurrence";
  schemaVersion: 1;
  occurrenceId: string;
  ownerId: string;
  itemId: string;
  documentId: string;
  conversationId: string | null;
  ingestionId: string | null;
  source: { kind: SourceDocument["kind"]; documentName: string; documentSha256: string; page: number | null; region: Region | null; pdfObject: string | null };
  image: { path: string; sha256: string; width: number; height: number; format: string };
  signals: ImageSignals;
  identity: {
    decision: IdentityDecision;
    matchedOccurrenceId: string | null;
    evidence: {
      /**
       * What was established. same_image: this occurrence is the same photograph as the matched one (identical, or
       * re-encoded, resized, cropped or turned): the only basis on which furniture is merged. possible_same_product: a
       * different photograph that looks alike (never merged). none: new furniture.
       */
      level?: "same_image" | "possible_same_product" | "none";
      /** How the photograph differs from the matched one: identical file, same pixels, re-encoded or resized, cropped, turned N°. */
      transform?: string;
      dhashDistance?: number;
      correlation?: number;
      fineCorrelation?: number;
      localDifference?: number;
      colourDifference?: number;
      rotation?: number;
      siglipCosine?: number | null;
      note: string;
    };
    at: string;
  };
  createdAt: string;
}

export interface FurnitureItem {
  recordType: "furniture_item";
  schemaVersion: 1;
  itemId: string;
  ownerId: string;
  createdAt: string;
  updatedAt: string;
  origin: "ingested" | "legacy_reference";
  /** The sourcing case (existing pipeline: analysis, comparison, Sol) for this furniture. */
  caseId: string | null;
  representativeOccurrenceId: string;
  occurrenceIds: string[];
  /** Pictures that are possibly the same product; never merged without image-level proof. */
  possibleDuplicates: { itemId: string; evidence: string; at: string }[];
  /** Looked alike, but their analyses differ in structure: different products. */
  differentDespiteLook: { itemId: string; evidence: string; at: string }[];
  history: { at: string; event: string; detail: string }[];
}

export type ItemOp = "reused" | "computed" | "deferred" | "failed" | "not_needed";

export interface ItemJob {
  key: string;
  documentId: string;
  page: number | null;
  region: Region | null;
  /** Extracted or uploaded image bytes for this item, under the document folder. */
  imagePath: string;
  state: "pending" | "identity" | "processing" | "done" | "failed" | "skipped";
  occurrenceId: string | null;
  itemId: string | null;
  decision: IdentityDecision | null;
  operations: {
    identitySiglip: "cached" | "computed" | "not_needed" | "unavailable" | null;
    analysis: ItemOp | null;
    /** The analysis used: made with the current model and instructions, or an older version (reused, not repeated automatically). */
    analysisVersion: { model: string | null; instructionsVersion: string | null; current: boolean } | null;
    comparison: ItemOp | null;
    solSent: number;
    solReused: number;
    offers: { recorded: number; unchanged: number; staleFieldsDeferred: number };
  };
  runId: string | null;
  resultRunId: string | null;
  detail: string | null;
}

export interface IngestionJob {
  recordType: "ingestion_job";
  schemaVersion: 1;
  ingestionId: string;
  ownerId: string;
  conversationId: string;
  requestId: string;
  createdAt: string;
  updatedAt: string;
  state: "queued" | "running" | "finished";
  starts: number;
  documentIds: string[];
  expanded: string[];
  items: ItemJob[];
  events: { at: string; type: string; detail: string; key?: string }[];
}

export interface Message {
  messageId: string;
  at: string;
  role: "user" | "assistant";
  kind: "upload" | "text" | "refinement" | "status";
  text: string;
  documentIds?: string[];
  ingestionId?: string;
  filter?: ResultFilter | null;
}

export interface ResultFilter {
  maxPrice: number | null;
  currency: string | null;
  maxMoq: number | null;
  category: string | null;
  verifiedOnly: boolean;
  sort: "relevance" | "price" | "moq";
}

export interface Conversation {
  recordType: "conversation";
  schemaVersion: 1;
  conversationId: string;
  ownerId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: Message[];
  activeFilter: ResultFilter | null;
}
