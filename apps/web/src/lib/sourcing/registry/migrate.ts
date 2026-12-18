import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveReferenceImage } from "../shortlisting/evidence";
import { listReferences, type Paths } from "../ui/data";
import { loadSavedFingerprint } from "../understanding/saved/saved-fingerprint";
import { imageSignals } from "./image-signals";
import { listRecords, newId, ownerDir, withOwnerLock, writeRecord, type FurnitureItem, type Occurrence, type SourceDocument } from "./store";

/**
 * Preservation and migration of the furniture analysed before the registry
 * existed (Ettrick, the coffee table and the evaluation photos): each analysed,
 * non-synthetic reference with a readable photo becomes a furniture item of the
 * default owner, pointing at its existing sourcing case. Nothing existing is
 * moved, copied over or rewritten: the registry only adds its own records,
 * and the case's analysis, comparisons and Sol assessments stay where they are
 * and are reused from there. Running it again adds only references that are
 * new since the last run.
 */

export const LEGACY_OWNER = "local";

export async function ensureLegacyItems(paths: Paths, owner: string, now = new Date()): Promise<{ added: string[]; skipped: { caseId: string; reason: string }[] }> {
  if (owner !== LEGACY_OWNER) return { added: [], skipped: [] };
  const marker = join(ownerDir(paths, owner), "migration.json");
  const refs = await listReferences(paths);
  const done = new Set<string>(JSON.parse(await readFile(marker, "utf8").catch(() => '{"cases":[]}')).cases);
  const todo = refs.filter((r) => !done.has(r.caseId));
  if (!todo.length) return { added: [], skipped: [] };
  return withOwnerLock(paths, owner, async () => {
    const items = await listRecords<FurnitureItem>(paths, owner, "item");
    const byCase = new Set(items.map((i) => i.caseId));
    const added: string[] = [];
    const skipped: { caseId: string; reason: string }[] = [];
    for (const r of todo) {
      if (byCase.has(r.caseId)) {
        done.add(r.caseId);
        continue;
      }
      if (r.synthetic || r.understanding !== "furniture_identified") {
        skipped.push({ caseId: r.caseId, reason: r.synthetic ? "synthetic" : `not analysed (${r.understanding})` });
        done.add(r.caseId);
        continue;
      }
      try {
        const saved = await loadSavedFingerprint(join(paths.predictions, `${r.caseId}.json`), r.caseId);
        const ref = await resolveReferenceImage(paths.imagesMap, saved);
        const bytes = new Uint8Array(await readFile(ref.path));
        const signals = await imageSignals(bytes);
        const at = now.toISOString();
        const doc: SourceDocument = {
          recordType: "source_document",
          schemaVersion: 1,
          documentId: newId("doc", now),
          ownerId: owner,
          conversationId: null,
          ingestionId: null,
          kind: "legacy_reference",
          name: `${r.caseId} (analysed before the registry)`,
          sha256: signals.sha256,
          bytes: (await stat(ref.path)).size,
          storedAs: ref.path,
          uploadedAt: at,
          pages: null,
          extraction: null,
          rejected: null,
        };
        const itemId = newId("fur", now);
        const occ: Occurrence = {
          recordType: "furniture_occurrence",
          schemaVersion: 1,
          occurrenceId: newId("occ", now),
          ownerId: owner,
          itemId,
          documentId: doc.documentId,
          conversationId: null,
          ingestionId: null,
          source: { kind: "legacy_reference", documentName: doc.name, documentSha256: signals.sha256, page: null, region: null, pdfObject: null },
          image: { path: ref.path, sha256: signals.sha256, width: signals.width, height: signals.height, format: signals.format },
          signals,
          identity: { decision: "new", matchedOccurrenceId: null, evidence: { level: "none", note: `existing sourcing case ${r.caseId}` }, at },
          createdAt: at,
        };
        const item: FurnitureItem = {
          recordType: "furniture_item",
          schemaVersion: 1,
          itemId,
          ownerId: owner,
          createdAt: at,
          updatedAt: at,
          origin: "legacy_reference",
          caseId: r.caseId,
          representativeOccurrenceId: occ.occurrenceId,
          occurrenceIds: [occ.occurrenceId],
          possibleDuplicates: [],
          differentDespiteLook: [],
          history: [{ at, event: "migrated", detail: `existing analysed reference ${r.caseId}; its analysis, comparisons and Sol assessments are reused in place` }],
        };
        await writeRecord(paths, owner, "document", doc.documentId, doc);
        await writeRecord(paths, owner, "occurrence", occ.occurrenceId, occ);
        await writeRecord(paths, owner, "item", item.itemId, item);
        added.push(r.caseId);
        done.add(r.caseId);
      } catch (error) {
        // Not marked done: tried again next time (for example when the photo becomes readable).
        skipped.push({ caseId: r.caseId, reason: error instanceof Error ? error.message.slice(0, 120) : "unreadable" });
      }
    }
    await writeFile(marker, `${JSON.stringify({ version: 1, cases: [...done].sort(), updatedAt: now.toISOString() }, null, 2)}\n`);
    return { added, skipped };
  });
}
