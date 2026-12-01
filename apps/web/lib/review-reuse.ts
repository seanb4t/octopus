import { prisma } from "@octopus/db";
import type { ReviewCoverage, ReviewOutcome } from "@/lib/review-coverage";

export type ReusableAttempt = { coverage: ReviewCoverage; outcome: ReviewOutcome };

/** The newest attempts of a pull request that a push compares with. */
export const REUSE_WINDOW = 50;

type AttemptRow = { coverage: unknown; outcome: unknown };

/**
 * One earlier attempt that a push can reuse: the attempt completed or was
 * itself a reuse, it has an outcome, its diff fingerprint equals the current
 * one, the same model is in use, its head differs from the current head, and
 * it ran under the same rules. An attempt from before the rules hash counts as
 * one with no rules.
 */
function reusableRow(row: AttemptRow, current: ReviewCoverage, model: string): ReusableAttempt | null {
  const prior = row.coverage as ReviewCoverage | null;
  const outcome = row.outcome as ReviewOutcome | null;
  const state = prior?.assessment?.state;
  if (prior?.version !== 1 || prior.complete !== true || (state !== "completed" && state !== "reused")
    || !outcome || !prior.headSha || prior.headSha === current.headSha
    || prior.diffFingerprint !== current.diffFingerprint || prior.assessment?.model !== model
    || (prior.repoRulesSha256 ?? null) !== (current.repoRulesSha256 ?? null)) return null;
  return { coverage: prior, outcome };
}

/**
 * The newest of the last REUSE_WINDOW attempts on the pull request that a push
 * can reuse. A branch that alternates between two diffs finds the attempt of
 * the same diff behind the attempt of the other one. A lookup failure gives
 * null, which reviews.
 */
export async function findReusableAttempt(pullRequestId: string, current: ReviewCoverage, model: string): Promise<ReusableAttempt | null> {
  if (!current.complete || !current.headSha || !current.diffFingerprint) return null;
  try {
    const rows = await prisma.reviewAttempt.findMany({
      where: { pullRequestId }, orderBy: { createdAt: "desc" }, take: REUSE_WINDOW, select: { coverage: true, outcome: true },
    });
    for (const row of rows) {
      const hit = reusableRow(row, current, model);
      if (hit) return hit;
    }
    return null;
  } catch (err) {
    console.warn("[reviewer] Failed to look up the earlier attempt for reuse:", err);
    return null;
  }
}
