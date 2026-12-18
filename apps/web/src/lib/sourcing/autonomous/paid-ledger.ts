import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withFileLock } from "../ui/analysis/register";

/**
 * The owner's spending ledger for unattended paid requests (GPT-6.1 Sol
 * comparisons and GPT-6 Luna analyses), shared by every run, case, upload and
 * process on this computer.
 *
 * - A request is reserved here, under a cross-process lock and with the
 *   limits checked, and the reservation is flushed to disk (fsync) before
 *   the request may be sent. Concurrent runs therefore cannot together
 *   exceed the daily limit.
 * - A reservation counts against the limits unless it is settled
 *   "not_sent" (the request provably never left this computer).
 * - A request key (case, listing, both image hashes, model, instructions)
 *   that was ever reserved and not settled "not_sent" is never reserved
 *   again automatically: a crash, timeout or failure is not retried.
 * - An unreadable ledger stops all unattended paid work (fails closed).
 */

export type PaidOutcome = "reserved" | "succeeded" | "not_succeeded" | "not_sent" | "unknown";

export type PaidKind = "sol" | "luna";

export interface PaidRequest {
  id: string;
  kind: PaidKind;
  caseId: string;
  listingId: string;
  requestKey: string;
  runId: string;
  /** The upload or catalogue ingestion the request belongs to, for per-upload limits. */
  scope: string | null;
  reservedAt: string;
  outcome: PaidOutcome;
  settledAt: string | null;
  detail: string | null;
}

type LedgerEvent =
  | { event: "reserve"; id: string; kind: PaidKind; caseId: string; listingId: string; requestKey: string; runId: string; scope?: string | null; at: string }
  | { event: "settle"; id: string; outcome: Exclude<PaidOutcome, "reserved">; at: string; detail: string };

export const DAY_MS = 24 * 3600_000;
export const ledgerPath = (autonomousRunsDir: string) => join(autonomousRunsDir, "paid-requests.jsonl");

export function solRequestKey(input: { caseId: string; listingId: string; candidateSha256: string; referenceSha256: string; model: string; instructionsVersion: string }): string {
  return createHash("sha256").update(JSON.stringify([input.caseId, input.listingId, input.candidateSha256, input.referenceSha256, input.model, input.instructionsVersion])).digest("hex");
}

export async function readLedger(autonomousRunsDir: string): Promise<{ requests: PaidRequest[]; unreadableLines: number }> {
  let text = "";
  try {
    text = await readFile(ledgerPath(autonomousRunsDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const byId = new Map<string, PaidRequest>();
  let unreadableLines = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e: LedgerEvent;
    try {
      e = JSON.parse(line) as LedgerEvent;
    } catch {
      unreadableLines++;
      continue;
    }
    if (e.event === "reserve" && typeof e.id === "string" && typeof e.requestKey === "string") {
      byId.set(e.id, { id: e.id, kind: e.kind ?? "sol", caseId: e.caseId, listingId: e.listingId, requestKey: e.requestKey, runId: e.runId, scope: e.scope ?? null, reservedAt: e.at, outcome: "reserved", settledAt: null, detail: null });
    } else if (e.event === "settle" && byId.has(e.id)) {
      const r = byId.get(e.id)!;
      // The first settlement is final: an outcome is never rewritten afterwards.
      if (r.outcome === "reserved") Object.assign(r, { outcome: e.outcome, settledAt: e.at, detail: e.detail });
    } else unreadableLines++;
  }
  return { requests: [...byId.values()], unreadableLines };
}

/** Appends and flushes to disk before returning. */
async function append(autonomousRunsDir: string, events: LedgerEvent[]): Promise<void> {
  const path = ledgerPath(autonomousRunsDir);
  await mkdir(dirname(path), { recursive: true });
  const fh = await open(path, "a");
  try {
    await fh.write(events.map((e) => `${JSON.stringify(e)}\n`).join(""));
    await fh.sync();
  } finally {
    await fh.close();
  }
}

const counts = (r: PaidRequest) => r.outcome !== "not_sent";

export function usage(requests: readonly PaidRequest[], now: Date, caseId?: string, kind: PaidKind = "sol", scope: string | null = null) {
  const counted = requests.filter((r) => counts(r) && r.kind === kind);
  return {
    today: counted.filter((r) => now.getTime() - Date.parse(r.reservedAt) < DAY_MS).length,
    forCase: caseId ? counted.filter((r) => r.caseId === caseId).length : 0,
    forScope: scope ? counted.filter((r) => r.scope === scope).length : 0,
  };
}

export type ReserveOutcome =
  | { ok: true; id: string }
  | { ok: false; reason: "daily_limit" | "photo_limit" | "upload_limit" | "already_attempted" | "ledger_unreadable"; detail: string };

export async function reservePaidRequest(
  autonomousRunsDir: string,
  input: { kind?: PaidKind; caseId: string; listingId: string; requestKey: string; runId: string; scope?: string | null },
  limits: { perPhoto: number; perDay: number; perScope?: number },
  now: Date,
): Promise<ReserveOutcome> {
  const kind = input.kind ?? "sol";
  const scope = input.scope ?? null;
  await mkdir(autonomousRunsDir, { recursive: true });
  return withFileLock(ledgerPath(autonomousRunsDir), async () => {
    const { requests, unreadableLines } = await readLedger(autonomousRunsDir);
    if (unreadableLines) return { ok: false, reason: "ledger_unreadable", detail: `${unreadableLines} line(s) of the paid-request ledger cannot be read; unattended paid requests are stopped` };
    const prior = requests.find((r) => counts(r) && r.requestKey === input.requestKey);
    if (prior) return { ok: false, reason: "already_attempted", detail: `this comparison was already attempted (${prior.outcome}, ${prior.reservedAt}); it is never repeated automatically` };
    const used = usage(requests, now, input.caseId, kind, scope);
    if (used.today >= limits.perDay) return { ok: false, reason: "daily_limit", detail: `the owner's daily ${kind === "luna" ? "analysis" : "Sol"} limit (${limits.perDay}) is used up` };
    if (used.forCase >= limits.perPhoto) return { ok: false, reason: "photo_limit", detail: `the owner's limit per photo (${limits.perPhoto}) is used up` };
    if (scope && limits.perScope !== undefined && used.forScope >= limits.perScope) return { ok: false, reason: "upload_limit", detail: `the owner's limit per upload or catalogue (${limits.perScope} ${kind === "luna" ? "analyses" : "comparisons"}) is used up` };
    const id = `${kind}-${randomUUID()}`;
    await append(autonomousRunsDir, [{ event: "reserve", id, kind, caseId: input.caseId, listingId: input.listingId, requestKey: input.requestKey, runId: input.runId, scope, at: now.toISOString() }]);
    return { ok: true, id };
  });
}

export async function settlePaidRequest(autonomousRunsDir: string, id: string, outcome: Exclude<PaidOutcome, "reserved">, detail: string, now: Date): Promise<void> {
  await withFileLock(ledgerPath(autonomousRunsDir), () => append(autonomousRunsDir, [{ event: "settle", id, outcome, at: now.toISOString(), detail: detail.slice(0, 300) }]));
}

/**
 * Reservations of a case still open while no run of that case is active (the caller holds the case lock): the run
 * stopped between reserving and recording the outcome. They become "unknown", stay counted and are never resent.
 */
export async function settleAbandoned(autonomousRunsDir: string, caseId: string, now: Date): Promise<PaidRequest[]> {
  return withFileLock(ledgerPath(autonomousRunsDir), async () => {
    const { requests } = await readLedger(autonomousRunsDir);
    const open = requests.filter((r) => r.caseId === caseId && r.outcome === "reserved"); // any kind
    if (open.length) await append(autonomousRunsDir, open.map((r) => ({ event: "settle" as const, id: r.id, outcome: "unknown" as const, at: now.toISOString(), detail: "the run stopped before recording an outcome; the request may have been sent" })));
    return open;
  });
}
