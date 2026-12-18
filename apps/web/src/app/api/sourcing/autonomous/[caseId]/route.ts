import { readJob } from "@/lib/sourcing/autonomous/jobs";
import { listAutonomousRuns, startAutonomousRun } from "@/lib/sourcing/autonomous/run";
import { CASE_ID } from "@/lib/sourcing/ui/data";
import { denyUnlessLocal, localPaths } from "@/lib/sourcing/ui/local-access";

export const runtime = "nodejs";
// Local SigLIP 2 and any owner-budgeted Sol comparisons run inside the request.
export const maxDuration = 300;

type Params = { params: Promise<{ caseId: string }> };

/**
 * Opening a page that shows automatic sourcing (JSON { action: "start" }): brings
 * the free, local part up to date (discovery from saved records, extraction,
 * local comparison) when the saved evidence changed. It is a page visit, so it
 * never makes a paid request: no analysis and no Sol comparison, whatever the
 * owner's budget (paid work belongs to the job the upload started). With
 * unchanged inputs it reuses the finished run and writes nothing.
 * Local only, same-origin.
 */
export async function POST(request: Request, { params }: Params) {
  const denied = denyUnlessLocal(request, { mutation: true });
  if (denied) return denied;
  const { caseId } = await params;
  if (!CASE_ID.test(caseId)) return Response.json({ error: "invalid_case" }, { status: 400 });
  if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) return Response.json({ error: "invalid_request", message: "Expected JSON." }, { status: 415 });
  const body = (await request.json().catch(() => null)) as { action?: unknown } | null;
  if (body?.action !== "start") return Response.json({ error: "invalid_request", message: 'Expected { action: "start" }.' }, { status: 400 });
  const outcome = await startAutonomousRun(localPaths(), caseId, { trigger: "visit" });
  if (!outcome.ok) return Response.json({ error: outcome.code, message: outcome.message }, { status: outcome.status, headers: { "Cache-Control": "no-store" } });
  return Response.json(outcome, { status: outcome.reused ? 200 : 201, headers: { "Cache-Control": "no-store" } });
}

/** The latest automatic run (and the upload's job) for this photo, for the page to show its progress. Reads files only. */
export async function GET(request: Request, { params }: Params) {
  const denied = denyUnlessLocal(request);
  if (denied) return denied;
  const { caseId } = await params;
  if (!CASE_ID.test(caseId)) return Response.json({ error: "invalid_case" }, { status: 400 });
  const paths = localPaths();
  const latest = (await listAutonomousRuns(paths, caseId)).at(-1) ?? null;
  const job = await readJob(paths, caseId);
  return Response.json({ run: latest, job: job ? { state: job.state, createdAt: job.createdAt } : null }, { headers: { "Cache-Control": "no-store" } });
}
