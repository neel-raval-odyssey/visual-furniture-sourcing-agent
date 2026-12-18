import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic } from "../discovery/providers/apify/run-journal";
import { caseIdForUpload } from "../ui/analysis/attempts";
import { CASE_ID, type Paths } from "../ui/data";
import { startAutonomousRun, type AutonomousDeps, type AutonomousOutcome } from "./run";

/**
 * The durable job a new photo starts: created once, by the upload itself,
 * before the upload is acknowledged, and run in the background. Nothing the
 * person does afterwards (opening, refreshing or revisiting a page, another
 * tab) starts it again or adds paid work. If the server stops mid-run, the
 * next server start resumes the job; the resumed run never repeats a request
 * that may have been sent (see run.ts and paid-ledger.ts).
 */

export interface AutonomousJob {
  recordType: "autonomous_job";
  schemaVersion: 1;
  caseId: string;
  uploadId: string;
  createdAt: string;
  updatedAt: string;
  state: "queued" | "running" | "finished";
  /** How many times a process started working on it (1 = never interrupted). */
  starts: number;
  runIds: string[];
  lastOutcome: string | null;
}

const jobFile = (paths: Paths, caseId: string) => join(paths.autonomousRuns, caseId, "job.json");

export async function readJob(paths: Paths, caseId: string): Promise<AutonomousJob | null> {
  if (!CASE_ID.test(caseId)) return null;
  try {
    return JSON.parse(await readFile(jobFile(paths, caseId), "utf8")) as AutonomousJob;
  } catch {
    return null;
  }
}

/** Creates the job for a new upload, exactly once (exclusive create); a second call returns the existing job. */
export async function createUploadJob(paths: Paths, uploadId: string, now: Date = new Date()): Promise<AutonomousJob> {
  const caseId = caseIdForUpload(uploadId);
  const job: AutonomousJob = { recordType: "autonomous_job", schemaVersion: 1, caseId, uploadId, createdAt: now.toISOString(), updatedAt: now.toISOString(), state: "queued", starts: 0, runIds: [], lastOutcome: null };
  await mkdir(join(paths.autonomousRuns, caseId), { recursive: true });
  try {
    await writeFile(jobFile(paths, caseId), `${JSON.stringify(job, null, 2)}\n`, { flag: "wx" });
    return job;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return (await readJob(paths, caseId)) ?? job;
  }
}

const active = new Map<string, Promise<void>>();
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** How long a job waits for another run of the same photo (a page visit's free comparison) to finish. */
const BUSY_RETRY = { attempts: 150, ms: 2000 };

/**
 * Runs the job in the background of this process (once per process; the photo's lock covers other processes).
 * Resolves when the job's run ends. Errors are recorded in the job, never thrown to the caller.
 */
export function launchJob(paths: Paths, caseId: string, deps: Omit<AutonomousDeps, "trigger"> = {}, retry = BUSY_RETRY): Promise<void> {
  const running = active.get(caseId);
  if (running) return running;
  const work = (async () => {
    const job = await readJob(paths, caseId);
    if (!job || job.state === "finished") return;
    const save = async (patch: Partial<AutonomousJob>) => {
      Object.assign(job, patch, { updatedAt: new Date().toISOString() });
      await writeJsonAtomic(jobFile(paths, caseId), job);
    };
    await save({ state: "running", starts: job.starts + 1 });
    const trigger = job.starts > 1 ? "resume" : "upload";
    let out: AutonomousOutcome | null = null;
    for (let i = 0; i < retry.attempts; i++) {
      out = await startAutonomousRun(paths, caseId, { ...deps, trigger });
      if (out.ok || out.code !== "already_running") break;
      await pause(retry.ms);
    }
    if (!out || (!out.ok && out.code === "already_running")) {
      // Another process is working on this photo; the job stays open and is resumed at the next server start.
      await save({ lastOutcome: "another run of this photo was still in progress" });
      return;
    }
    await save({ state: "finished", runIds: out.ok && out.runId ? [...job.runIds, out.runId] : job.runIds, lastOutcome: out.ok ? out.status : `${out.code}: ${out.message}` });
  })()
    .catch(async (error: unknown) => {
      const job = await readJob(paths, caseId);
      if (job) await writeJsonAtomic(jobFile(paths, caseId), { ...job, updatedAt: new Date().toISOString(), lastOutcome: `error: ${error instanceof Error ? error.message : "unknown"}`.slice(0, 300) }).catch(() => {});
    })
    .finally(() => active.delete(caseId));
  active.set(caseId, work);
  return work;
}

/** At server start: continue every job a stopped server left queued or running. */
export async function resumeUnfinishedJobs(paths: Paths, deps: Omit<AutonomousDeps, "trigger"> = {}): Promise<string[]> {
  const names = await readdir(paths.autonomousRuns).catch(() => [] as string[]);
  const resumed: string[] = [];
  for (const caseId of names.filter((n) => CASE_ID.test(n))) {
    const job = await readJob(paths, caseId);
    if (job && job.state !== "finished") {
      resumed.push(caseId);
      void launchJob(paths, caseId, deps);
    }
  }
  return resumed;
}

/** Resolves when every job this process started has ended (tests, orderly shutdown). */
export const whenJobsIdle = async () => {
  while (active.size) await Promise.all([...active.values()]);
};
