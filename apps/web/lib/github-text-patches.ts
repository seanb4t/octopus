import { createHash } from "node:crypto";
import { inspectReviewPatch, type ReviewFileInput } from "@/lib/review-coverage";

const fullSha = /^[0-9a-f]{40}$/;

/** Fixed reasons for a file whose patch GitHub left out and Octopus could not prove. */
export const unavailableReasons = {
  binary: "binary file",
  mode: "mode change",
  renameEdit: "rename with an edit and no patch",
  cutOff: "raw diff cut off",
  tooLarge: "file over the size limit",
  notProven: "patch not proven",
} as const;

/** Stands in for the patch of a file in the diff rebuilt from the files API. */
export const missingPatchText = "(binary or too large)";

/** The content of a file at the merge base, as one base read returned it. */
export type BaseContent = { content: string } | { tooLarge: true } | undefined;

export function gitBlobSha(content: string): string {
  return createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest("hex");
}

/** Whether a file without a patch needs the base read of design D-1 and D-3. */
export function needsBaseContent(file: ReviewFileInput, section: string | undefined): boolean {
  return file.patch === undefined && file.unavailable === undefined && !!section
    && (file.change === "modified" || file.change === "removed") && !/^(?:Binary files |GIT binary patch)/m.test(section);
}

/** Recover a GitHub text patch the files API omitted, from the raw diff it already fetched. */
export function recoverGitHubTextPatch(
  file: ReviewFileInput,
  revision: { headSha: string; baseSha: string },
  section: string | undefined,
  base?: BaseContent,
): string | undefined {
  return file.change === "added" ? recoverAddedGitHubTextPatch(file, revision, section)
    : file.change === "modified" ? recoverModifiedGitHubTextPatch(file, revision, section, base)
    : file.change === "removed" ? recoverRemovedGitHubTextPatch(file, revision, section, base)
    : undefined;
}

/** The fixed reason for a file that has no patch after recovery and no evidence. */
export function unavailableReason(file: ReviewFileInput, section: string | undefined, base?: BaseContent): string {
  // After the three header lines, only a rebuilt section holds this text as a whole line.
  if (!section || section.split("\n", 4)[3] === missingPatchText) return unavailableReasons.cutOff;
  if (/^(?:Binary files |GIT binary patch)/m.test(section)) return unavailableReasons.binary;
  if (/^(?:old|new) mode /m.test(section)) return unavailableReasons.mode;
  if (file.change === "renamed") return unavailableReasons.renameEdit;
  if (base && "tooLarge" in base) return unavailableReasons.tooLarge;
  return unavailableReasons.notProven;
}

function safePath(path: string): boolean {
  return path.length <= 4096 && /^[a-zA-Z0-9._/-]+$/.test(path)
    && path.split("/").every(part => part && part !== "." && part !== "..");
}

function safeSection(file: ReviewFileInput, revision: { headSha: string; baseSha: string }, section: string | undefined): section is string {
  return !!section?.endsWith("\n") && file.patch === undefined && file.unavailable === undefined
    && file.previousPath === undefined
    && [revision.headSha, revision.baseSha].every(sha => fullSha.test(sha) && !/^0+$/.test(sha))
    && safePath(file.path);
}

const headBlob = (file: ReviewFileInput) => !!file.blobSha && fullSha.test(file.blobSha) && !/^0+$/.test(file.blobSha);

/**
 * Apply ordered, complete hunks to the base content. Every context and deleted
 * line must equal the base line it names, or nothing is returned.
 */
export function applyTextHunks(base: string, patch: string): string | undefined {
  const parsed = inspectReviewPatch(patch);
  if (!parsed.complete) return;
  // Each base line keeps its own terminator, so a last line without one stays exact.
  const baseLines = base.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const lines = patch.slice(0, -1).split("\n");
  const noNewline = "\\ No newline at end of file";
  let out = "", cursor = 0, i = 0;
  for (const hunk of parsed.hunks) {
    const oldPos = hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1;
    if (!Number.isSafeInteger(oldPos) || oldPos < cursor || oldPos > baseLines.length) return;
    out += baseLines.slice(cursor, oldPos).join("");
    cursor = oldPos;
    while (i < lines.length && !lines[i].startsWith("@@ ")) i++;
    i++;
    while (i < lines.length && !lines[i].startsWith("@@ ")) {
      const line = lines[i++];
      if (line === noNewline) continue;
      const text = line.slice(1) + (lines[i] === noNewline ? "" : "\n");
      if (line[0] === " " || line[0] === "-") {
        if (baseLines[cursor] !== text) return;
        cursor++;
        if (line[0] === " ") out += text;
      } else if (line[0] === "+") out += text;
      else return;
    }
  }
  return out + baseLines.slice(cursor).join("");
}

/**
 * Recover an in-place text edit whose patch GitHub left out of pulls/{n}/files
 * (it drops patches past its size limit and reports 0 lines). The base content
 * must have the old blob id of the section, and the hunks applied to it must
 * give the head blob id that the files API names.
 */
export function recoverModifiedGitHubTextPatch(
  file: ReviewFileInput,
  revision: { headSha: string; baseSha: string },
  section: string | undefined,
  base?: BaseContent,
): string | undefined {
  if (!safeSection(file, revision, section) || file.change !== "modified" || !headBlob(file)
    || !base || !("content" in base)) return;

  const lines = section.slice(0, -1).split("\n");
  if (lines[0] !== `diff --git a/${file.path} b/${file.path}`
    || lines[2] !== `--- a/${file.path}` || lines[3] !== `+++ b/${file.path}`) return;
  // Mode changes, renames and binary sections carry other header lines and fail here.
  const index = /^index ([0-9a-f]{7,40})\.\.([0-9a-f]{7,40}) 100(?:644|755)$/.exec(lines[1] ?? "");
  if (!index || /^0+$/.test(index[1]) || index[1] === index[2] || !file.blobSha!.startsWith(index[2])) return;
  if (!(lines[4] ?? "").startsWith("@@ ")) return;
  if (base.content.includes("\0") || !gitBlobSha(base.content).startsWith(index[1])) return;

  const patch = lines.slice(4).join("\n") + "\n";
  if (patch.includes("\0")) return;
  const parsed = inspectReviewPatch(patch);
  if (!parsed.complete) return;
  // The blob proves the content. The new coordinates, which place inline
  // comments, must still follow from the old ones and the hunks before them.
  let delta = 0;
  for (const hunk of parsed.hunks) {
    const oldPos = hunk.oldLines === 0 ? hunk.oldStart + 1 : hunk.oldStart;
    const newPos = hunk.newLines === 0 ? hunk.newStart + 1 : hunk.newStart;
    if (newPos - oldPos !== delta) return;
    delta += hunk.newLines - hunk.oldLines;
  }
  const head = applyTextHunks(base.content, patch);
  return head !== undefined && gitBlobSha(head) === file.blobSha ? patch : undefined;
}

/** Recover a whole deleted text file, proven against its blob at the merge base. */
export function recoverRemovedGitHubTextPatch(
  file: ReviewFileInput,
  revision: { headSha: string; baseSha: string },
  section: string | undefined,
  base?: BaseContent,
): string | undefined {
  if (!safeSection(file, revision, section) || file.change !== "removed" || !base || !("content" in base)) return;

  const lines = section.slice(0, -1).split("\n");
  if (lines[0] !== `diff --git a/${file.path} b/${file.path}`
    || !/^deleted file mode 100(?:644|755)$/.test(lines[1] ?? "")
    || lines[3] !== `--- a/${file.path}` || lines[4] !== "+++ /dev/null") return;
  const index = /^index ([0-9a-f]{7,40})\.\.0{7,40}$/.exec(lines[2] ?? "");
  if (!index || /^0+$/.test(index[1])) return;
  if (!/^@@ -1(?:,[1-9]\d*)? \+0,0 @@(?: .*)?$/.test(lines[5] ?? "")) return;
  const patch = lines.slice(5).join("\n") + "\n";
  const parsed = inspectReviewPatch(patch);
  if (!parsed.complete || parsed.hunks.length !== 1 || parsed.additions !== 0) return;

  const content = rebuild(lines.slice(6), "-");
  if (content === undefined || content.includes("\0")) return;
  const blob = gitBlobSha(content);
  return blob === gitBlobSha(base.content) && blob.startsWith(index[1]) ? patch : undefined;
}

/** Recover only whole added text files whose reconstructed bytes match Git's blob. */
export function recoverAddedGitHubTextPatch(
  file: ReviewFileInput,
  revision: { headSha: string; baseSha: string },
  section: string | undefined,
): string | undefined {
  // GitHub reports 0 lines past its patch limit, so the counts prove nothing here.
  if (!safeSection(file, revision, section) || file.change !== "added" || !headBlob(file)) return;

  const lines = section.slice(0, -1).split("\n");
  if (lines[0] !== `diff --git a/${file.path} b/${file.path}`
    || lines[1] !== "new file mode 100644"
    || lines[3] !== "--- /dev/null" || lines[4] !== `+++ b/${file.path}`) return;
  const index = /^index 0{7,40}\.\.([0-9a-f]{7,40})$/.exec(lines[2] ?? "");
  if (!index || !file.blobSha!.startsWith(index[1])) return;
  // One complete added-file hunk avoids trusting arbitrary/overlapping ranges.
  if (!/^@@ -0,0 \+1(?:,[1-9]\d*)? @@(?: .*)?$/.test(lines[5] ?? "")) return;
  const patch = lines.slice(5).join("\n") + "\n";
  const parsed = inspectReviewPatch(patch);
  if (!parsed.complete || parsed.hunks.length !== 1 || parsed.deletions !== 0
    || parsed.hunks[0].newLines !== parsed.additions) return;

  const content = rebuild(lines.slice(6), "+");
  if (content === undefined || content.includes("\0")) return;
  return gitBlobSha(content) === file.blobSha ? patch : undefined;
}

function rebuild(lines: string[], side: "+" | "-"): string | undefined {
  let content = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith(side)) content += line.slice(1) + "\n";
    else if (line === "\\ No newline at end of file" && i === lines.length - 1 && content.endsWith("\n")) content = content.slice(0, -1);
    else return;
  }
  return content;
}
