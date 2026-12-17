import ignore from "ignore";
import { inspectReviewPatch, reviewFilePriority, type ReviewInput, type ReviewFileInput } from "@/lib/review-coverage";
import { createBinaryAssetEvidence, indexGitHubBinarySections } from "@/lib/review-binary-assets";
import { indexGitHubDiffSections } from "@/lib/github-diff-sections";
import { createEmptyFileEvidence } from "@/lib/github-empty-files";
import { needsBaseContent, recoverGitHubTextPatch, unavailableReason, type BaseContent } from "@/lib/github-text-patches";
import { createRenameEvidence } from "@/lib/github-renamed-files";
import { buildGeneratedMatcher } from "@/lib/generated-files";

/** Limits of the base reads that prove a recovered patch (design D-2). */
export const MAX_BASE_READ_BYTES = 1_000_000;
export const MAX_BASE_READ_FILES = 20;

type PullMetadata = { head?: { sha?: string }; base?: { sha?: string }; changed_files?: number };
type ChangedFile = { filename: string; previous_filename?: string; status: string; patch?: string | null; additions?: number; deletions?: number; sha?: string };

/** Fetch the complete inventory independently of diff size. No comment or diff
 * content can declare coverage; only provider pagination and pinned revisions do. */
export async function fetchGitHubReviewInput(options: {
  readJson: (suffix: string) => Promise<unknown>;
  fetchDiff: (revision: { headSha: string; baseSha: string }) => Promise<string>;
  expectedHead: string | null;
  onDiffError?: (error: unknown, revision: { headSha: string; baseSha: string }) => void;
  maxPatchChars: number;
  /** The merge base of the base and head commits, which the raw diff compares with. */
  readMergeBase?: (revision: { headSha: string; baseSha: string }) => Promise<string | undefined>;
  /** One file at a commit. Returns tooLarge past MAX_BASE_READ_BYTES, undefined when absent. */
  readFile?: (path: string, ref: string) => Promise<BaseContent>;
  /** The .octopusignore rules at the PR base. An ignored file uses no base read and no patch budget. */
  readIgnored?: (revision: { headSha: string; baseSha: string }) => Promise<((path: string) => boolean) | undefined>;
}): Promise<{ input: ReviewInput; rawDiff: string }> {
  const before = await options.readJson("") as PullMetadata;
  if (!before.head?.sha || !before.base?.sha || (options.expectedHead && before.head.sha !== options.expectedHead)) {
    throw new Error("PR revision changed before review input was fetched");
  }
  // Preserve the existing large-PR delegation boundary. That path must also
  // report unknown coverage until it has an independently verified inventory.
  const rawDiff = await options.fetchDiff({ headSha: before.head.sha, baseSha: before.base.sha }).catch(error => {
    options.onDiffError?.(error, { headSha: before.head!.sha!, baseSha: before.base!.sha! });
    throw error;
  });
  const binarySections = indexGitHubBinarySections(rawDiff);
  const textSections = indexGitHubDiffSections(rawDiff);
  const revision = { provider: "github", headSha: before.head.sha, baseSha: before.base.sha };
  const files: ReviewFileInput[] = [];
  let sourceChars = 0, supportingChars = 0;
  let inventoryComplete = false;
  let mergeBase: Promise<string | undefined> | undefined;
  // The review drops an ignored file later, so it must not use up a limit here.
  // If the rules cannot be read, every file counts, and the later filter still applies.
  const ignored = await options.readIgnored?.(revision).catch(() => undefined);
  const generated = buildGeneratedMatcher();
  let baseReads = 0;
  const readBase = async (path: string): Promise<BaseContent> => {
    if (!options.readMergeBase || !options.readFile) return;
    if (ignored?.(path)) return;
    if (baseReads >= MAX_BASE_READ_FILES) return { tooLarge: true };
    baseReads++;
    mergeBase ??= options.readMergeBase(revision).catch(() => undefined);
    const ref = await mergeBase;
    // A failed read leaves the file unproven, which is the result without a read.
    return ref ? options.readFile(path, ref).catch(() => undefined) : undefined;
  };
  const expectedFiles = Number.isSafeInteger(before.changed_files) && before.changed_files! >= 0 ? before.changed_files! : null;
  for (let page = 1; page <= 30; page++) {
    const response = await options.readJson(`/files?per_page=100&page=${page}`);
    if (!Array.isArray(response)) throw new Error("Invalid GitHub changed-file response");
    for (const value of response) {
      const file = value as ChangedFile;
      if (typeof file.filename !== "string" || typeof file.status !== "string") throw new Error("Invalid GitHub changed-file entry");
      const source = reviewFilePriority(file.filename) === 0;
      // The matchers throw on a path that is not relative to the repository.
      const excluded = ignore.isPathValid(file.filename)
        && (ignored?.(file.filename) || generated.ignores(file.filename));
      const remaining = excluded ? options.maxPatchChars
        : source ? options.maxPatchChars * 2 - sourceChars : options.maxPatchChars / 2 - supportingChars;
      const reviewFile: ReviewFileInput = { path: file.filename, previousPath: file.previous_filename, change: file.status, additions: file.additions, deletions: file.deletions, blobSha: file.sha };
      const section = textSections.get(file.filename);
      const base = file.patch === undefined && needsBaseContent(reviewFile, section) ? await readBase(file.filename) : undefined;
      const availablePatch = file.patch === undefined
        ? recoverGitHubTextPatch(reviewFile, revision, section, base)
        : file.patch;
      if (file.patch === undefined && typeof availablePatch === "string") {
        // The blob id proved the recovered patch. Past its patch limit GitHub
        // reports 0 lines, so the counts come from the proven patch instead.
        const parsed = inspectReviewPatch(availablePatch);
        reviewFile.additions = parsed.additions;
        reviewFile.deletions = parsed.deletions;
      }
      const patch = typeof availablePatch === "string" && availablePatch.length <= Math.min(options.maxPatchChars, remaining) ? availablePatch : undefined;
      const counted = excluded ? 0 : patch?.length ?? 0;
      if (source) sourceChars += counted;
      else supportingChars += counted;
      reviewFile.patch = patch;
      reviewFile.unavailable = typeof availablePatch === "string" && patch === undefined ? "File exceeds retained patch budget" : undefined;
      if (file.patch === undefined) reviewFile.binaryEvidence = createBinaryAssetEvidence(reviewFile, revision, binarySections.get(file.filename));
      if (file.patch == null) reviewFile.emptyEvidence = createEmptyFileEvidence(reviewFile, revision, section);
      if (file.patch == null) reviewFile.renameEvidence = createRenameEvidence(reviewFile, revision, section);
      if (reviewFile.patch === undefined && reviewFile.unavailable === undefined && !reviewFile.binaryEvidence
        && !reviewFile.emptyEvidence && !reviewFile.renameEvidence) reviewFile.unavailable = unavailableReason(reviewFile, section, base);
      files.push(reviewFile);
    }
    if (response.length < 100 || (expectedFiles !== null && files.length >= expectedFiles)) {
      inventoryComplete = expectedFiles !== null && files.length === expectedFiles;
      break;
    }
  }
  const after = await options.readJson("") as PullMetadata;
  if (after.head?.sha !== before.head.sha || after.base?.sha !== before.base.sha || after.changed_files !== before.changed_files) {
    throw new Error("PR revision changed while review input was being fetched");
  }
  return { rawDiff, input: { provider: "github", headSha: before.head.sha, baseSha: before.base.sha, expectedFiles, inventoryComplete, files, limitations: inventoryComplete ? [] : ["GitHub changed-file pagination or file count is incomplete (maximum 3,000 files)."] } };
}
