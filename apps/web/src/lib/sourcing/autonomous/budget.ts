/**
 * The application owner's limits for automatic (unattended) work, set once in
 * configuration (apps/web/.env.local). End users never approve a request or a
 * charge; the owner decides here what the application may spend on its own.
 * Every limit defaults to zero/off: with nothing configured, the autonomous
 * workflow makes no paid request and uses only saved evidence.
 *
 * - VFSA_AUTONOMOUS_SOL_PER_RUN: new GPT-6.1 Sol comparisons one sourcing run may send (default 0).
 * - VFSA_AUTONOMOUS_SOL_PER_DAY: new Sol comparisons all autonomous runs together may send in 24 hours (default: the per-run limit).
 * - VFSA_AUTONOMOUS_MAX_LISTINGS: listings one run considers (default 20, at most 50).
 * - VFSA_AUTONOMOUS_ANALYSIS=1: analyse a newly uploaded photo with GPT-6 Luna automatically, once (default off).
 * - VFSA_AUTONOMOUS_LUNA_PER_DAY: automatic analyses across all uploads in 24 hours, when switched on (default 20, at most 500).
 * - VFSA_AUTONOMOUS_LUNA_PER_UPLOAD: automatic analyses one upload (one photo batch or catalogue) may use (default 10, at most 200);
 *   further new furniture in it waits ("deferred") instead of being analysed.
 *
 * Merely having API credentials configured enables nothing.
 */

export interface OwnerBudget {
  solPerRun: number;
  solPerDay: number;
  maxListings: number;
  autoAnalysis: boolean;
  lunaPerDay: number;
  lunaPerUpload: number;
  /** Configuration values that were present but unusable (treated as 0/off). */
  problems: string[];
}

export function ownerBudget(env: Record<string, string | undefined> = process.env): OwnerBudget {
  const problems: string[] = [];
  /** A whole number ≥ 0, capped; unset uses the default, an unusable value counts as 0 (the safe side). */
  const int = (name: string, unset: number, max: number) => {
    const raw = env[name]?.trim();
    if (!raw) return unset;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) {
      problems.push(`${name} is not a whole number ≥ 0; treated as 0`);
      return 0;
    }
    return Math.min(n, max);
  };
  const solPerRun = int("VFSA_AUTONOMOUS_SOL_PER_RUN", 0, 20);
  const solPerDay = int("VFSA_AUTONOMOUS_SOL_PER_DAY", solPerRun, 200);
  const maxListings = Math.max(1, int("VFSA_AUTONOMOUS_MAX_LISTINGS", 20, 50));
  const flag = env.VFSA_AUTONOMOUS_ANALYSIS?.trim() ?? "";
  if (flag && flag !== "1" && flag !== "0") problems.push("VFSA_AUTONOMOUS_ANALYSIS must be 1 or 0; treated as off");
  const lunaPerDay = int("VFSA_AUTONOMOUS_LUNA_PER_DAY", 20, 500);
  const lunaPerUpload = int("VFSA_AUTONOMOUS_LUNA_PER_UPLOAD", 10, 200);
  return { solPerRun, solPerDay, maxListings, autoAnalysis: flag === "1", lunaPerDay, lunaPerUpload, problems };
}
