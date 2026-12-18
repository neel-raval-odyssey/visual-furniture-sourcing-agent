/**
 * Runs once when the Next.js server starts. With the local sourcing UI
 * enabled (development only), it resumes automatic sourcing jobs and
 * conversation uploads that a stopped server left unfinished. A resumed job never repeats a paid request
 * that may already have been sent; page visits never start paid work.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { localSourcingEnabled, localPaths } = await import("./lib/sourcing/ui/local-access");
  if (!localSourcingEnabled()) return;
  const { resumeUnfinishedJobs } = await import("./lib/sourcing/autonomous/jobs");
  const resumed = await resumeUnfinishedJobs(localPaths()).catch(() => [] as string[]);
  if (resumed.length) console.log(`[sourcing] resuming ${resumed.length} unfinished automatic sourcing job(s)`);
  // Conversation uploads (photos and catalogues): continue unfinished ingestions; finished items are never redone.
  const { resumeUnfinishedIngestions } = await import("./lib/sourcing/registry/ingest");
  const { currentOwner } = await import("./lib/sourcing/registry/store");
  const ingestions = await resumeUnfinishedIngestions(localPaths(), currentOwner()).catch(() => [] as string[]);
  if (ingestions.length) console.log(`[sourcing] resuming ${ingestions.length} unfinished upload(s)`);
}
