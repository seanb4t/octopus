import { createHash } from "node:crypto";
import type { ReviewFileInput, ReviewInput } from "@/lib/review-coverage";

const fullSha = /^(?!0{40}$)[0-9a-f]{40}$/;
type Revision = Pick<ReviewInput, "provider" | "headSha" | "baseSha">;
export type RenameEvidence = {
  provider: "github";
  headSha: string;
  baseSha: string;
  path: string;
  previousPath: string;
  rawSection: string;
  rawSectionSha256: string;
};

const safePath = (path: string) => path.length <= 4096 && /^[a-zA-Z0-9._/-]+$/.test(path)
  && path.split("/").every(part => part && part !== "." && part !== "..");

/** A rename with no edit has no hunk. Its raw section names both paths and 100% similarity. */
export function createRenameEvidence(file: ReviewFileInput, revision: Revision, section: string | undefined): RenameEvidence | undefined {
  if (!section || revision.provider !== "github" || !revision.headSha || !revision.baseSha
    || !fullSha.test(revision.headSha) || !fullSha.test(revision.baseSha)
    || file.change !== "renamed" || file.previousPath === undefined || file.previousPath === file.path
    || file.patch !== undefined || file.unavailable !== undefined
    || (file.additions ?? 0) !== 0 || (file.deletions ?? 0) !== 0
    || !safePath(file.path) || !safePath(file.previousPath)) return;
  const lines = section.split("\n");
  if (lines.length !== 5 || lines[4] !== ""
    || lines[0] !== `diff --git a/${file.previousPath} b/${file.path}`
    || lines[1] !== "similarity index 100%"
    || lines[2] !== `rename from ${file.previousPath}`
    || lines[3] !== `rename to ${file.path}`) return;
  return { provider: "github", headSha: revision.headSha, baseSha: revision.baseSha, path: file.path,
    previousPath: file.previousPath, rawSection: section, rawSectionSha256: createHash("sha256").update(section).digest("hex") };
}

/** Recheck persisted evidence before treating its declaration as supplied input. */
export function validateRenameEvidence(file: ReviewFileInput, revision: Revision, evidence: RenameEvidence | undefined): RenameEvidence | undefined {
  if (!evidence || typeof evidence.rawSection !== "string") return;
  const verified = createRenameEvidence(file, revision, evidence.rawSection);
  if (!verified || Object.keys(evidence).length !== Object.keys(verified).length
    || (Object.keys(verified) as (keyof RenameEvidence)[]).some(key => evidence[key] !== verified[key])) return;
  return verified;
}

export const renameNote = (evidence: RenameEvidence) => `Renamed ${evidence.previousPath} to ${evidence.path} with no change\n`;
