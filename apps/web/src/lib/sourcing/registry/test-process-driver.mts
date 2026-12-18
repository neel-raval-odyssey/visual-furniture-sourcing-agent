/**
 * TEST-ONLY: runs one ingestion step in its own operating-system process, so restart tests share nothing but the
 * files on disk. Every paid model is a controlled stand-in: GPT-6 Luna answers from RAW in call order (and can kill
 * its own process in the middle of a "sent" request), SigLIP 2 is a fake, Sol only counts. Nothing leaves the
 * computer. Input: the VFSA_DRIVER environment variable (JSON). Output: one JSON line on stdout.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EmbedRequest } from "../shortlisting/protocol";
import { COMMIT, fakeResponse } from "../shortlisting/test-fixtures";
import { localPaths } from "../ui/local-access";
import { OpenAIVisionClient, type ResponsesParseFn } from "../understanding/openai/vision-client";
import { compareSignals, imageSignals } from "./image-signals";
import { resumeUnfinishedIngestions, runIngestion, submit, summarize, whenIngestionsIdle } from "./ingest";
import { readRecord, type IngestionJob } from "./store";
import { RAW } from "./test-pdf";

const args = JSON.parse(process.env.VFSA_DRIVER!) as {
  root: string;
  mode: "ingest" | "resume";
  label: string;
  file?: string;
  conversationId?: string | null;
  requestId?: string;
  now: string;
  answers: (keyof typeof RAW)[];
  crashOnLunaCall?: number;
};
const paths = localPaths(args.root);
const log = (name: string, line: string) => appendFileSync(join(args.root, name), `${line}\n`);

// Controlled GPT-6 Luna through the real client class.
const answers = [...args.answers];
let calls = 0;
const parse = async () => {
  calls++;
  log("luna-calls.log", args.label);
  if (args.crashOnLunaCall === calls) {
    process.kill(process.pid, "SIGKILL"); // the process dies while the request is out
    await new Promise(() => {});
  }
  const raw = RAW[answers.shift()!];
  return { id: `resp_test_${args.label}_${calls}`, model: "gpt-6-luna", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "{}", parsed: raw }] }], output_parsed: raw, usage: { input_tokens: 1000, output_tokens: 300, total_tokens: 1300, output_tokens_details: { reasoning_tokens: 50 } } };
};
// Injected through the analysis's own dependency (the default would build the real OpenAI client).
const createVision = (_key: string, settings: { model: string }) => new OpenAIVisionClient({ parse: parse as unknown as ResponsesParseFn, model: settings.model });

const env = { status: "ok" as const, runtime: {}, imageFormats: {}, device: { auto: "cpu", reason: "test" } };
const comparisonRunner = {
  embed: async (r: EmbedRequest) => fakeResponse(r, Object.fromEntries(r.groups.filter((g) => g.images.length).map((g, i) => [g.id, Number((0.9 - i * 0.05).toFixed(4))]))),
  environment: async (m: { id: string }) => ({ ...env, model: { id: m.id, cached: true, revision: COMMIT } }),
};
const identityRunner = {
  embed: async (r: EmbedRequest) => {
    const ref = await imageSignals(readFileSync(r.reference.path));
    const scores: Record<string, number> = {};
    for (const g of r.groups) scores[g.id] = Math.min(0.999, compareSignals(ref, await imageSignals(readFileSync(g.images[0].path))).fineCorrelation + 0.03);
    return fakeResponse(r, scores);
  },
  environment: comparisonRunner.environment,
};
const verifier = { verify: async ({ caseId, listingId }: { caseId: string; listingId: string }) => (log("sol-calls.log", `${args.label} ${caseId} ${listingId}`), { outcome: "not_succeeded" as const, detail: "[TEST] sent" }) };
const ownerEnv = { OPENAI_API_KEY: "sk-test-never-sent", VFSA_AUTONOMOUS_ANALYSIS: "1", VFSA_AUTONOMOUS_SOL_PER_RUN: "2", VFSA_AUTONOMOUS_SOL_PER_DAY: "50" };
const deps = {
  env: ownerEnv,
  analyzeDeps: { env: ownerEnv, createVision },
  runner: comparisonRunner,
  identityRunner,
  verifier,
  now: () => new Date(args.now),
  busyRetry: { attempts: 600, ms: 50 },
};
globalThis.fetch = (async () => {
  throw new Error("[TEST] no network");
}) as typeof fetch;

if (args.mode === "ingest") {
  const sub = await submit(paths, "local", { conversationId: args.conversationId ?? null, requestId: args.requestId!, files: [{ name: args.label, bytes: new Uint8Array(readFileSync(args.file!)) }], text: null }, new Date(args.now));
  if (!sub.ok || !sub.ingestionId) throw new Error(JSON.stringify(sub));
  await runIngestion(paths, "local", sub.ingestionId, deps);
  const job = (await readRecord<IngestionJob>(paths, "local", "ingestion", sub.ingestionId))!;
  console.log(JSON.stringify({ pid: process.pid, conversationId: sub.conversationId, ingestionId: sub.ingestionId, reused: sub.reused, items: job.items.map((i) => ({ itemId: i.itemId, decision: i.decision, state: i.state, operations: i.operations, detail: i.detail })), summary: summarize(job).ops, lunaCallsHere: calls }));
} else {
  const ids = await resumeUnfinishedIngestions(paths, "local", deps);
  await whenIngestionsIdle();
  const jobs = [];
  for (const id of ids) {
    const job = (await readRecord<IngestionJob>(paths, "local", "ingestion", id))!;
    jobs.push({ ingestionId: id, state: job.state, starts: job.starts, items: job.items.map((i) => ({ itemId: i.itemId, decision: i.decision, state: i.state, operations: i.operations, detail: i.detail })), events: job.events.map((e) => e.type) });
  }
  console.log(JSON.stringify({ pid: process.pid, resumed: ids, jobs, lunaCallsHere: calls }));
}
process.exit(0);
