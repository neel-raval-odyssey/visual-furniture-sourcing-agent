import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { withFileLock } from "../ui/analysis/register";

/**
 * An exclusive lock that lasts as long as the process holding it: one
 * automatic sourcing run per photo across every process on this computer
 * (the web server, a second server, a command-line tool). A run can take
 * minutes, so the lock does not expire by time while its process lives; a
 * lock whose process has ended is stale and may be taken over. Taking over
 * happens under a short mutex, so two processes can never both win.
 */

/** Longer than any run can take; protects against a reused process id. */
const MAX_AGE_MS = 6 * 3600_000;

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface HeldLock {
  token: string;
  release(): Promise<void>;
}

interface LockFile {
  pid: number;
  token: string;
  label: string;
  at: string;
}

async function readLock(path: string): Promise<LockFile | null | "unreadable"> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const v = JSON.parse(text) as LockFile;
    return typeof v.pid === "number" && typeof v.token === "string" ? v : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** Null when another live process (or this one) holds the lock. */
export async function acquireProcessLock(path: string, label: string, now: () => Date = () => new Date()): Promise<HeldLock | null> {
  await mkdir(dirname(path), { recursive: true });
  const token = randomUUID();
  const won = await withFileLock(`${path}.guard`, async () => {
    const held = await readLock(path);
    if (held === "unreadable") {
      // Written by a holder that stopped mid-write; give a live writer a moment before treating it as stale.
      const age = now().getTime() - (await stat(path).then((s) => s.mtimeMs).catch(() => 0));
      if (age < 10_000) return false;
    } else if (held && processAlive(held.pid) && now().getTime() - Date.parse(held.at) < MAX_AGE_MS) {
      return false;
    }
    if (held) await unlink(path).catch(() => {});
    await writeFile(path, JSON.stringify({ pid: process.pid, token, label, at: now().toISOString() } satisfies LockFile), { flag: "wx" });
    return true;
  });
  if (!won) return null;
  return {
    token,
    release: async () => {
      await withFileLock(`${path}.guard`, async () => {
        const held = await readLock(path);
        if (held && held !== "unreadable" && held.token === token) await unlink(path).catch(() => {});
      });
    },
  };
}
