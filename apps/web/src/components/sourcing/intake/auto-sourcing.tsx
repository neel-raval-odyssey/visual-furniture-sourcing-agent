"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { AutonomousRun, AutoStage, WaitingReason } from "@/lib/sourcing/autonomous/run";
import { Notice } from "../primitives";

const STEPS: [AutoStage, string][] = [
  ["reference", "Understanding your furniture"],
  ["discovery", "Finding products"],
  ["extraction", "Reading product details"],
  ["comparison", "Comparing designs with your photo"],
  ["verification", "Detailed design checks"],
  ["result", "Recommendations"],
];

/** Same address as resultsHref in lib/sourcing/ui/simple (a server module this client component must not import). */
const resultsHref = (caseId: string, runId: string) => `/sourcing/results/${caseId}/${runId}`;

const STATE_LABEL: Record<string, string> = { done: "Done", running: "Working…", pending: "Next", skipped: "Not needed", waiting: "Waiting", failed: "Couldn't finish" };

const WAITING_TITLE: Record<WaitingReason, string> = {
  analysis_off: "Automatic photo analysis is switched off on this computer",
  analysis_limit: "This photo's analysis is waiting for the owner's analysis limit",
  analysis_in_progress: "Your photo is being analysed",
  analysis_unavailable: "Your photo can't be analysed on this computer right now",
  no_furniture: "No furniture was found in this photo",
  analysis_unsuccessful: "The photo's analysis didn't finish",
  same_photo: "You uploaded this photo before",
};

type JobView = { state: "queued" | "running" | "finished"; createdAt: string } | null;
const POLL_MS = 2000;
const MAX_POLLS = 450; // 15 minutes

/**
 * Automatic sourcing for the photo, with nothing for the person to approve or fill in.
 *
 * - "follow" (the upload page): shows the job the upload started, and opens the
 *   recommendations by itself when they are ready (once per browser session).
 * - "start" (the Find page): opening it brings the free local comparison up to
 *   date; a page visit never starts paid work. Unchanged inputs reuse the finished run.
 */
export function AutoSourcing({ caseId, initial, mode = "start", job = null }: { caseId: string; initial: AutonomousRun | null; mode?: "start" | "follow"; job?: JobView }) {
  const router = useRouter();
  const [run, setRun] = useState<AutonomousRun | null>(initial);
  const [jobState, setJobState] = useState<JobView>(job);
  const [working, setWorking] = useState(mode === "start" || (job !== null && job.state !== "finished"));
  const [problem, setProblem] = useState<string | null>(null);
  /** The page-visit POST is sent once per mounted page, even when React runs the effect twice (development). */
  const posted = useRef(false);
  const postDone = useRef(false);
  /** Whether the upload's job was still unfinished when the page was rendered (only then is there anything to follow). */
  const following = useRef(mode === "follow" && job !== null && job.state !== "finished");

  // Polling is set up on every run of the effect and torn down by its cleanup, so a double run never leaves it stopped.
  useEffect(() => {
    let stopped = false;
    let polls = 0;
    const read = async () => {
      const body = (await fetch(`/api/sourcing/autonomous/${caseId}`, { cache: "no-store" }).then((x) => x.json()).catch(() => null)) as { run?: AutonomousRun | null; job?: JobView } | null;
      if (stopped) return body;
      if (body?.run) setRun(body.run);
      if (body && "job" in body) setJobState(body.job ?? null);
      return body;
    };
    const stop = () => {
      stopped = true;
      clearInterval(timer);
    };
    const timer = setInterval(async () => {
      if (stopped) return;
      const body = await read();
      polls++;
      const finished = !!body?.run && body.run.status !== "running" && (!body.job || body.job.state === "finished");
      // The Find page keeps following a job that is still running (its own start was refused while the job worked).
      if ((mode === "follow" && finished) || (mode === "start" && postDone.current && (finished || !body?.run)) || polls >= MAX_POLLS) {
        stop();
        setWorking(false);
      }
    }, POLL_MS);
    if (mode === "start" && !posted.current) {
      posted.current = true;
      fetch(`/api/sourcing/autonomous/${caseId}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "start" }) })
        .then(async (res) => {
          const body = (await res.json().catch(() => ({}))) as { message?: string };
          if (!res.ok && res.status !== 409) setProblem(body.message ?? "Sourcing could not start.");
        })
        .catch(() => setProblem("The local server could not be reached."))
        .finally(() => {
          postDone.current = true; // the next poll reads the final state, then stops
        });
    } else if (mode === "follow" && !following.current) {
      stop();
    }
    return stop;
  }, [caseId, mode]);

  // The upload's own journey ends on its recommendations without another click (once per session, so Back still works).
  useEffect(() => {
    if (mode !== "follow" || !run) return;
    const key = `vfsa:auto-forwarded:${caseId}`;
    const target = run.sameAsUpload ? `/sourcing/uploads/${run.sameAsUpload}` : run.status === "completed" && run.resultRunId && run.trigger && run.trigger !== "visit" ? resultsHref(caseId, run.resultRunId) : null;
    if (!target) return;
    try {
      if (window.sessionStorage.getItem(key) === target) return;
      window.sessionStorage.setItem(key, target);
    } catch {
      // storage unavailable: still forward
    }
    router.replace(target);
  }, [mode, run, caseId, router]);

  const replayOnly = run ? run.sources.every((s) => s.mode === "replay" || s.status !== "ok") : true;
  const found = run?.sources.reduce((n, s) => n + s.listings, 0) ?? 0;
  const unverified = run?.verification?.stillUnverified ?? 0;
  const active = working || run?.status === "running" || (jobState !== null && jobState.state !== "finished");

  return (
    <section aria-labelledby="auto-sourcing" className="space-y-5 rounded-2xl border border-line bg-paper p-5">
      <h2 id="auto-sourcing" className="font-serif text-2xl text-ink">
        {run?.status === "completed" ? "Your recommendations are ready" : active ? "Finding similar furniture…" : "Finding similar furniture"}
      </h2>
      <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {STEPS.map(([key, label]) => {
          const s = run?.stages[key]?.state ?? "pending";
          return (
            <li key={key} className="flex items-center justify-between gap-3 rounded-xl border border-line px-4 py-3 text-sm">
              <span className="text-ink">{label}</span>
              <span className={s === "done" ? "text-ok" : s === "failed" ? "text-bad" : "text-muted"}>{STATE_LABEL[s] ?? s}</span>
            </li>
          );
        })}
      </ol>
      {run?.status === "completed" ? (
        <div className="space-y-3">
          <p className="text-ink-soft">
            {found} product{found === 1 ? "" : "s"} found{replayOnly ? " among products already saved on this computer" : ""}.
            {unverified ? ` ${unverified} ${unverified === 1 ? "has" : "have"} not had a detailed design check yet; they are shown in visual-similarity order.` : ""}
          </p>
          {run.resultRunId ? <Link href={resultsHref(caseId, run.resultRunId)} className="inline-flex min-h-12 items-center justify-center gap-2 rounded-full bg-ink px-6 text-base font-medium text-paper hover:bg-ink-soft">See recommendations</Link> : <p className="text-ink-soft">None of the products found has a photo to compare yet.</p>}
          {replayOnly ? <p className="text-sm text-muted">Live search on Alibaba.com is not switched on yet, so results come from products saved earlier.</p> : null}
        </div>
      ) : run?.status === "waiting" ? (
        <Notice tone="neutral" title={run.waiting ? WAITING_TITLE[run.waiting.reason] : "Waiting for the photo's analysis"}>
          {run.waiting?.message ?? "Sourcing starts as soon as your furniture has been analysed."}
        </Notice>
      ) : run?.status === "failed" || run?.status === "interrupted" || problem ? (
        <Notice tone="warn" title="Sourcing couldn't finish">
          {problem ?? "Something went wrong on this computer. Try opening the page again later."}
        </Notice>
      ) : null}
    </section>
  );
}
