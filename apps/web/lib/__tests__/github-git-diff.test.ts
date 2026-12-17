import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { gitHubAuthHeader } from "@/lib/git-auth-env";
import { computeGitDiff } from "@/lib/github-git-diff";
import { gitBlobSha, unavailableReasons } from "@/lib/github-text-patches";
import { prepareReviewInput } from "@/lib/review-coverage";

mock.module("server-only", () => ({}));
mock.module("@octopus/db", () => ({ prisma: {} }));
const { getPullRequestReviewInput } = await import("@/lib/github");
const { clearGithubAppConfigCache } = await import("@/lib/github-app-config");
const appEnv = { GITHUB_APP_ID: process.env.GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY: process.env.GITHUB_APP_PRIVATE_KEY };

const token = "ghs_fixtureInstallationToken";
const authHeader = gitHubAuthHeader(token);
const realPath = process.env.PATH!;
const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
const root = mkdtempSync(join(tmpdir(), "octopus-git-diff-test-"));
const work = join(root, "work"), bin = join(root, "bin"), calls = join(root, "calls"), leaks = join(root, "leaks");

let server: Server, url = "", mode: "serve" | "refuse-contents" | "hang" = "serve";
let contentFetches = 0;
let mergeBase = "", baseHead = "", head = "";

const git = (...args: string[]) => execFileSync(realGit, ["-C", work, "-c", "user.name=t", "-c", "user.email=t@example.invalid",
  "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
const write = (path: string, content: string) => {
  mkdirSync(dirname(join(work, path)), { recursive: true });
  writeFileSync(join(work, path), content);
};
const commit = (message: string) => { git("add", "-A"); git("commit", "-q", "-m", message); return git("rev-parse", "HEAD"); };

beforeAll(async () => {
  mkdirSync(work); mkdirSync(bin);
  git("init", "-q", "-b", "main");
  git("config", "uploadpack.allowFilter", "true");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  write("src/old.ts", "export const moved = 1;\n");
  write("docs/café.md", "one\n");
  mergeBase = commit("base");
  git("checkout", "-q", "-b", "feature");
  mkdirSync(join(work, "lib"));
  renameSync(join(work, "src/old.ts"), join(work, "lib/new.ts"));
  write("docs/café.md", "two\n");
  write("src/empty.ts", "");
  head = commit("feature");
  git("checkout", "-q", "main");
  write("src/later.ts", "export const later = 1;\n");
  baseHead = commit("main moved on");

  // First in PATH: records each call, and looks for the credential in its
  // arguments and in the repository before and after the real command.
  writeFileSync(join(bin, "git"), `#!/bin/sh
echo "$$ $*" >> "${calls}"
dir=\${1#--git-dir=}
scan() {
  case "$*" in *"${token}"*|*"${authHeader.slice(6)}"*) echo arguments >> "${leaks}";; esac
  if grep -rqF -e "${token}" -e "${authHeader.slice(6)}" "$dir" 2>/dev/null; then echo files >> "${leaks}"; fi
}
scan "$@"
if [ "$2 $3" = "remote add" ]; then "${realGit}" "$1" remote add origin "$TEST_GIT_URL"; else "${realGit}" "$@"; fi
code=$?
scan "$@"
exit $code
`);
  chmodSync(join(bin, "git"), 0o755);

  server = createServer((req, res) => {
    if (mode === "hang") return;
    if (req.headers.authorization !== authHeader) {
      res.writeHead(401, { "WWW-Authenticate": "Basic" }).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const body = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
      // The first fetch names a depth. A later one downloads file contents for the diff.
      if (body.includes("command=fetch") && !body.includes("deepen")) {
        contentFetches++;
        if (mode === "refuse-contents") { res.writeHead(500).end(); return; }
      }
      const [path, query = ""] = req.url!.split("?");
      const cgi = spawn(realGit, ["http-backend"], { env: { PATH: realPath, GIT_PROJECT_ROOT: work, GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: path, QUERY_STRING: query, REQUEST_METHOD: req.method!, CONTENT_TYPE: req.headers["content-type"] ?? "",
        CONTENT_LENGTH: String(body.length), GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""), REMOTE_USER: "x" } });
      const out: Buffer[] = [];
      cgi.stdout.on("data", chunk => out.push(chunk));
      cgi.on("close", () => {
        const reply = Buffer.concat(out), end = reply.indexOf("\r\n\r\n");
        const headers = Object.fromEntries(reply.subarray(0, end).toString().split("\r\n").map(line => line.split(/: (.*)/s).slice(0, 2)));
        const status = Number.parseInt(headers.Status ?? "200", 10);
        delete headers.Status;
        res.writeHead(status, headers).end(reply.subarray(end + 4));
      });
      cgi.stdin.end(body);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/.git`;
});

const realFetch = globalThis.fetch;
let output: string[] = [];
const spies: { mockRestore: () => void }[] = [];

beforeEach(() => {
  mode = "serve"; contentFetches = 0; output = [];
  rmSync(calls, { force: true }); rmSync(leaks, { force: true });
  process.env.PATH = `${bin}:${realPath}`;
  process.env.TEST_GIT_URL = url;
  for (const method of ["log", "warn", "error"] as const) {
    spies.push(spyOn(console, method).mockImplementation((...args: unknown[]) => { output.push(args.map(String).join(" ")); }));
  }
});

afterEach(async () => {
  process.env.PATH = realPath;
  delete process.env.TEST_GIT_URL;
  globalThis.fetch = realFetch;
  for (const spy of spies.splice(0)) spy.mockRestore();
  // These hold for every run above, with a diff or with an error.
  expect(existsSync(leaks)).toBe(false);
  expect(output.join("\n")).not.toContain(token);
  expect(output.join("\n")).not.toContain(authHeader.slice(6));
  for (const line of existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []) {
    const [, group, dir] = /^(\d+) --git-dir=(\S+)/.exec(line)!;
    expect(existsSync(dir)).toBe(false);
    expect(await groupEnds(Number(group))).toBe(true);
  }
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true });
});

/** The system reaps a killed grandchild a moment after the kill. */
async function groupEnds(group: number): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    try { process.kill(-group, 0); } catch { return true; }
    await Bun.sleep(10);
  }
  return false;
}

const diff = (options: Partial<Parameters<typeof computeGitDiff>[0]> = {}) =>
  computeGitDiff({ cloneUrl: url, authHeader, mergeBase, headSha: head, ...options });

describe("computeGitDiff", () => {
  it("gives the real sections, with credentials for the file contents", async () => {
    const raw = await diff();
    expect(raw).toContain("diff --git a/src/old.ts b/lib/new.ts\nsimilarity index 100%\nrename from src/old.ts\nrename to lib/new.ts\n");
    expect(raw).toContain("diff --git a/src/empty.ts b/src/empty.ts\nnew file mode 100644\nindex ");
    expect(raw).toContain("diff --git a/docs/café.md b/docs/café.md\n");
    expect(raw).toContain("-one\n+two\n");
    expect(contentFetches).toBeGreaterThan(0);
  });

  it("holds no change of a base branch that moved on", async () => {
    expect(await diff()).not.toContain("later.ts");
    expect(await diff({ mergeBase: baseHead })).toContain("later.ts");
  });

  it("refuses a commit id that is not 40 hexadecimal digits before git runs", async () => {
    for (const bad of ["--upload-pack=x", "main", "0".repeat(40), head.slice(0, 39)]) {
      await expect(diff({ headSha: bad })).rejects.toThrow("invalid revision");
      await expect(diff({ mergeBase: bad })).rejects.toThrow("invalid revision");
    }
    expect(existsSync(calls)).toBe(false);
  });

  it("fails with a fixed reason when the server refuses the fetch", async () => {
    await expect(diff({ authHeader: gitHubAuthHeader("other") })).rejects.toThrow(/^fetch failed$/);
  });

  it("fails with a fixed reason when the server refuses the file contents", async () => {
    mode = "refuse-contents";
    await expect(diff()).rejects.toThrow(/^diff failed$/);
    expect(contentFetches).toBeGreaterThan(0);
  });

  it("stops the whole process group when the server never answers", async () => {
    mode = "hang";
    // The limit covers git init too. On a stalled machine it can end there, so
    // the limit grows until a run reaches the fetch.
    for (let limit = 1_500; ; limit *= 2) {
      await expect(diff({ fetchTimeoutMs: limit })).rejects.toThrow(/^time limit reached$/);
      if (existsSync(calls) && readFileSync(calls, "utf8").includes(" fetch ")) break;
    }
  }, 60_000);
});

describe("a raw diff that GitHub refuses with 406", () => {
  const files = [
    { filename: "docs/café.md", status: "modified", additions: 1, deletions: 1, sha: gitBlobSha("two\n"), patch: "@@ -1 +1 @@\n-one\n+two" },
    { filename: "lib/new.ts", previous_filename: "src/old.ts", status: "renamed", additions: 0, deletions: 0, sha: gitBlobSha("export const moved = 1;\n") },
    { filename: "src/empty.ts", status: "added", additions: 0, deletions: 0, sha: gitBlobSha("") },
  ];
  /** The whole path of a review, where only the replies of GitHub are fixtures. */
  const coverage = async (mergeBaseReply: () => Response) => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/access_tokens")) return Response.json({ token });
      if (path === `/repos/acme/app/compare/${baseHead}...${head}`) return mergeBaseReply();
      if (path === "/repos/acme/app/pulls/7/files") return Response.json(files);
      if (path !== "/repos/acme/app/pulls/7") return new Response(null, { status: 404 });
      if (new Headers(init?.headers).get("accept") === "application/vnd.github.diff") return new Response(null, { status: 406 });
      return Response.json({ head: { sha: head }, base: { sha: baseHead }, changed_files: files.length });
    }) as typeof fetch;
    const { input, rawDiff } = await getPullRequestReviewInput(0, "acme", "app", 7, head);
    return { rawDiff, ...prepareReviewInput(input, { maxChars: 100_000 }).coverage };
  };
  const compared = () => Response.json({ merge_base_commit: { sha: mergeBase } });

  beforeEach(() => {
    process.env.GITHUB_APP_ID = "1";
    process.env.GITHUB_APP_PRIVATE_KEY = generateKeyPairSync("rsa", {
      modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" },
    }).privateKey;
    clearGithubAppConfigCache();
  });

  afterEach(() => {
    for (const name of ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"] as const) {
      if (appEnv[name] === undefined) delete process.env[name];
      else process.env[name] = appEnv[name];
    }
    clearGithubAppConfigCache();
  });

  it("is computed with git from the merge base, so every file is supplied", async () => {
    const result = await coverage(compared);
    expect(result.files.map(f => [f.path, f.state])).toEqual(files.map(f => [f.filename, "supplied"]));
    expect(result.complete).toBe(true);
    expect(result.rawDiff).not.toContain("later.ts");
  });

  it("falls back to the files API when git fails, and names the reason", async () => {
    mode = "refuse-contents";
    const result = await coverage(compared);
    expect(result.files.map(f => [f.state, f.reason])).toEqual([
      ["supplied", undefined], ["unavailable", unavailableReasons.cutOff], ["unavailable", unavailableReasons.cutOff],
    ]);
    expect(output).toContain("[github] No git diff for acme/app#7: diff failed");
  });

  it("falls back when the merge base cannot be read", async () => {
    const result = await coverage(() => new Response(null, { status: 404 }));
    expect(result.files[0].state).toBe("supplied");
    expect(result.files[1].reason).toBe(unavailableReasons.cutOff);
    expect(output).toContain("[github] No git diff for acme/app#7: merge base unavailable");
    expect(existsSync(calls)).toBe(false);
  });
});
