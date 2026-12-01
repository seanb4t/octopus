import { describe, it, expect, mock, beforeEach } from "bun:test";
import type { ReviewCoverage, ReviewOutcome } from "@/lib/review-coverage";

// Attempts of the pull request, newest first, as the query orders them.
let rows: { coverage: unknown; outcome: unknown }[] = [];
mock.module("@octopus/db", () => ({
  prisma: {
    reviewAttempt: {
      findFirst: async () => rows[0] ?? null,
      findMany: async ({ take }: { take?: number }) => rows.slice(0, take ?? rows.length),
    },
  },
}));
const { findReusableAttempt } = await import("../review-reuse");

const M1 = "octopus-review";
function coverage(head: string, fingerprint: string, opts: { complete?: boolean; model?: string; state?: string; rules?: string | null } = {}): ReviewCoverage {
  return {
    ...(opts.rules === undefined ? {} : { repoRulesSha256: opts.rules }),
    version: 1, provider: "github", headSha: head, baseSha: "base", inventoryComplete: true, expectedFiles: 1,
    complete: opts.complete ?? true, files: [], limitations: [], diffFingerprint: fingerprint,
    assessment: { state: opts.state ?? "completed", model: opts.model ?? M1 },
  } as unknown as ReviewCoverage;
}
function outcome(over: Partial<ReviewOutcome> = {}): ReviewOutcome {
  return { findings: 0, visibleFindings: 0, event: "COMMENT", conclusion: "success", title: "t", reviewId: 1, summary: "", ...over };
}
const attempt = (c: ReviewCoverage, o: ReviewOutcome = outcome()) => ({ coverage: c, outcome: o });
const reusedHead = async (current: ReviewCoverage, model = M1) => (await findReusableAttempt("pr", current, model))?.coverage.headSha ?? null;

beforeEach(() => { rows = []; });

describe("findReusableAttempt", () => {
  it("reuses the last attempt after a rebase with no change to the diff", async () => {
    rows = [attempt(coverage("a".repeat(40), "X"))];
    expect(await reusedHead(coverage("b".repeat(40), "X"))).toBe("a".repeat(40));
  });

  it("reuses the attempt of the same diff on a branch that alternates between two diffs", async () => {
    rows = [attempt(coverage("B", "Y")), attempt(coverage("A", "X"))];
    expect(await reusedHead(coverage("C", "X"))).toBe("A");
  });

  it("reuses the earlier attempt when the last attempt is incomplete", async () => {
    rows = [attempt(coverage("B", "X", { complete: false })), attempt(coverage("A", "X"))];
    expect(await reusedHead(coverage("C", "X"))).toBe("A");
  });

  it("reviews when the only attempt with the same diff had incomplete coverage", async () => {
    rows = [attempt(coverage("A", "X", { complete: false }))];
    expect(await reusedHead(coverage("B", "X"))).toBeNull();
  });

  it("reviews when the attempt with the same diff is older than the newest 50", async () => {
    rows = [...Array.from({ length: 50 }, (_, i) => attempt(coverage(`H${i}`, `D${i}`))), attempt(coverage("A", "X"))];
    expect(await reusedHead(coverage("NEW", "X"))).toBeNull();
  });

  it("reviews a diff that no completed attempt reviewed", async () => {
    rows = [attempt(coverage("A", "X")), attempt(coverage("B", "Y", { state: "failed" }))];
    expect(await reusedHead(coverage("C", "Z"))).toBeNull();
    expect(await reusedHead(coverage("C", "Y"))).toBeNull();
  });

  it("reviews when only attempts with another model reviewed the diff", async () => {
    rows = [attempt(coverage("A", "X", { model: "old-model" }))];
    expect(await reusedHead(coverage("B", "X"))).toBeNull();
  });

  it("reuses the attempt of the model that is back in use", async () => {
    rows = [attempt(coverage("B", "X", { model: "M2" })), attempt(coverage("A", "X", { model: M1 }))];
    expect(await reusedHead(coverage("C", "X"), M1)).toBe("A");
  });

  it("reviews after the rules file changed on the base branch", async () => {
    rows = [attempt(coverage("A", "X", { rules: "R1" }))];
    expect(await reusedHead(coverage("B", "X", { rules: "R2" }))).toBeNull();
  });

  it("reviews after the switch turned on with a rules file on the base branch", async () => {
    rows = [attempt(coverage("A", "X", { rules: null }))];
    expect(await reusedHead(coverage("B", "X", { rules: "R1" }))).toBeNull();
  });

  it("reviews when the attempt had rules and the push has none", async () => {
    rows = [attempt(coverage("A", "X", { rules: "R1" }))];
    expect(await reusedHead(coverage("B", "X", { rules: null }))).toBeNull();
  });

  it("reuses after the switch turned on with no rules file", async () => {
    rows = [attempt(coverage("A", "X", { rules: null }))];
    expect(await reusedHead(coverage("B", "X", { rules: null }))).toBe("A");
  });

  it("reuses an attempt from before the rules hash when the push has no rules", async () => {
    rows = [attempt(coverage("A", "X"))];
    expect(await reusedHead(coverage("B", "X", { rules: null }))).toBe("A");
  });

  it("reuses when the rules stay the same", async () => {
    rows = [attempt(coverage("A", "X", { rules: "R1" }))];
    expect(await reusedHead(coverage("B", "X", { rules: "R1" }))).toBe("A");
  });

  it("reuses the older attempt that ran under the current rules", async () => {
    rows = [attempt(coverage("B", "X", { rules: "R1" })), attempt(coverage("A", "X", { rules: "R2" }))];
    expect(await reusedHead(coverage("C", "X", { rules: "R2" }))).toBe("A");
  });

  it("keeps the conclusion and the finding of a reused failure", async () => {
    const finding = "| 🔴 | lib/a.ts:3 | The loop never ends |";
    rows = [attempt(coverage("A", "X"), outcome({ conclusion: "failure", findings: 1, visibleFindings: 1, summary: finding }))];
    const hit = await findReusableAttempt("pr", coverage("B", "X"), M1);
    expect(hit?.outcome.conclusion).toBe("failure");
    expect(hit?.outcome.summary).toContain("The loop never ends");
  });
});
