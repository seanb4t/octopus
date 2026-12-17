import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitAuthEnv } from "@/lib/git-auth-env";

const fullSha = /^(?!0{40}$)[0-9a-f]{40}$/;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export type GitDiffFailure = "invalid revision" | "fetch failed" | "diff failed" | "time limit reached" | "output over the limit";

/** Carries a fixed reason only. The error of a child process holds its command and output. */
export class GitDiffError extends Error {
  constructor(readonly reason: GitDiffFailure) {
    super(reason);
    this.name = "GitDiffError";
  }
}

function runGit(args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, failure: GitDiffFailure): Promise<string> {
  return new Promise((resolve, reject) => {
    // A process group of its own: a kill of git alone leaves git-remote-http
    // running, with the credential in its environment.
    const child = spawn("git", args, { detached: true, stdio: ["ignore", "pipe", "ignore"], env });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stopped: GitDiffFailure | undefined;
    const stop = (reason: GitDiffFailure) => {
      stopped ??= reason;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group already ended.
      }
    };
    const timer = setTimeout(() => stop("time limit reached"), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) stop("output over the limit");
      else chunks.push(chunk);
    });
    child.on("error", () => {
      clearTimeout(timer);
      reject(new GitDiffError(failure));
    });
    child.on("close", code => {
      clearTimeout(timer);
      if (stopped || code !== 0) reject(new GitDiffError(stopped ?? failure));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

/**
 * The diff from the merge base to the head, in the format of GitHub's raw diff.
 * Git fetches the two commits without file contents, and the diff downloads only
 * the contents it reads.
 */
export async function computeGitDiff(options: {
  cloneUrl: string;
  authHeader: string;
  mergeBase: string;
  headSha: string;
  fetchTimeoutMs?: number;
  diffTimeoutMs?: number;
}): Promise<string> {
  const { cloneUrl, authHeader, mergeBase, headSha, fetchTimeoutMs = 120_000, diffTimeoutMs = 60_000 } = options;
  if (!fullSha.test(mergeBase) || !fullSha.test(headSha)) throw new GitDiffError("invalid revision");
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...gitAuthEnv(authHeader),
  };
  const dir = await mkdtemp(join(tmpdir(), "octopus-diff-"));
  const repo = `--git-dir=${dir}`;
  // Automatic maintenance detaches from the process group and can outlive it.
  const quiet = ["-c", "maintenance.auto=false", "-c", "gc.auto=0"];
  try {
    await runGit([repo, "init", "--bare", "--quiet", "--template="], env, fetchTimeoutMs, "fetch failed");
    await runGit([repo, "remote", "add", "origin", cloneUrl], env, fetchTimeoutMs, "fetch failed");
    await runGit([repo, ...quiet, "fetch", "--quiet", "--no-tags", "--depth=1", "--filter=blob:none", "origin", mergeBase, headSha],
      env, fetchTimeoutMs, "fetch failed");
    // A quoted path makes indexGitHubDiffSections drop every section.
    return await runGit([repo, ...quiet, "-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-color",
      "--full-index", "--find-renames", mergeBase, headSha, "--"], env, diffTimeoutMs, "diff failed");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {
      console.warn("[github] Could not remove a temporary diff repository");
    });
  }
}
