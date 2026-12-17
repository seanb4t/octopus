import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fetchGitHubReviewInput, MAX_BASE_READ_BYTES, MAX_BASE_READ_FILES } from "@/lib/github-review-input";
import { gitBlobSha, missingPatchText, unavailableReasons, type BaseContent } from "@/lib/github-text-patches";
import { prepareReviewInput } from "@/lib/review-coverage";
import { readReviewText } from "@/lib/review-fetch";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
const head = "1".repeat(40), base = "2".repeat(40);

async function fetch(files: unknown[], raw: string, options: {
  mergeBase?: string;
  contents?: Record<string, BaseContent>;
} = {}) {
  const reads: string[] = [];
  const input = (await fetchGitHubReviewInput({ expectedHead: head, maxPatchChars: 200_000,
    fetchDiff: async () => raw,
    readJson: async suffix => suffix ? files : { head: { sha: head }, base: { sha: base }, changed_files: files.length },
    readMergeBase: async () => options.mergeBase ?? base,
    readFile: async (path, ref) => { reads.push(`${path}@${ref}`); return options.contents?.[`${path}@${ref}`]; },
  })).input;
  return Object.assign(input, { reads });
}

describe("seanb4t/engram#1008: a patch past GitHub's cap", () => {
  const file = JSON.parse(fixture("engram-1008-ui-package.files.json"));
  const section = fixture("engram-1008-ui-package.section.diff");
  const baseContent = fixture("engram-1008-ui-package.base.json");
  const mergeBase = "4586e89a45b9ad6958ec49cbab6a92c92f810d1c";

  it("matches the recorded blob ids", () => {
    expect(file).toMatchObject({ status: "modified", additions: 0, deletions: 0 });
    expect(gitBlobSha(baseContent)).toBe("035837bc04b1b2c46cc05fdcd3b8319cedb91275");
  });

  it("supplies the file, proven by its head blob id", async () => {
    const input = await fetch([file], section, { mergeBase, contents: { [`ui/package.json@${mergeBase}`]: { content: baseContent } } });
    expect(input.reads).toEqual([`ui/package.json@${mergeBase}`]);
    expect(input.files[0]).toMatchObject({ additions: 1, deletions: 1, unavailable: undefined });
    expect(input.files[0].patch).toBe(section.slice(section.indexOf("@@ ")));
    const prepared = prepareReviewInput(input, { maxChars: 10_000 });
    expect(prepared.coverage.complete).toBe(true);
    expect(prepared.coverage.files[0]).toMatchObject({ state: "supplied", blobSha: file.sha });
  });

  it("refuses a base content that is not the old blob", async () => {
    const other = baseContent.replace('"3.1.1"', '"3.1.2"');
    const input = await fetch([file], section, { mergeBase, contents: { [`ui/package.json@${mergeBase}`]: { content: other } } });
    expect(input.files[0]).toMatchObject({ patch: undefined, unavailable: unavailableReasons.notProven });
  });
});

describe("the merge base, not the PR base", () => {
  const content = "a\nb\nc\n";
  const patch = "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n";
  const headContent = "a\nB\nc\n";
  const path = "src/x.ts";
  const raw = `diff --git a/${path} b/${path}\nindex ${gitBlobSha(content).slice(0, 9)}..${gitBlobSha(headContent).slice(0, 9)} 100644\n--- a/${path}\n+++ b/${path}\n` + patch;
  const file = { filename: path, status: "modified", additions: 0, deletions: 0, sha: gitBlobSha(headContent) };

  it("reads the base content at the merge base when main moved on", async () => {
    const mergeBase = "3".repeat(40);
    // At the PR base the file changed again, so only the merge base proves the hunks.
    const input = await fetch([file], raw, { mergeBase, contents: {
      [`${path}@${base}`]: { content: "a\nb\nc\nd\n" },
      [`${path}@${mergeBase}`]: { content },
    } });
    expect(input.reads).toEqual([`${path}@${mergeBase}`]);
    expect(input.files[0].patch).toBe(patch);
  });

  it("leaves the file unproven when the merge base cannot be read", async () => {
    const input = (await fetchGitHubReviewInput({ expectedHead: head, maxPatchChars: 200_000,
      fetchDiff: async () => raw,
      readJson: async suffix => suffix ? [file] : { head: { sha: head }, base: { sha: base }, changed_files: 1 },
      readMergeBase: async () => { throw new Error("compare failed"); },
      readFile: async () => ({ content }),
    })).input;
    expect(input.files[0]).toMatchObject({ patch: undefined, unavailable: unavailableReasons.notProven });
  });
});

describe("a deleted file", () => {
  const path = "docs/old.md";
  const content = "one\ntwo\n";
  const patch = "@@ -1,2 +0,0 @@\n-one\n-two\n";
  const raw = `diff --git a/${path} b/${path}\ndeleted file mode 100644\nindex ${gitBlobSha(content).slice(0, 9)}..000000000\n--- a/${path}\n+++ /dev/null\n` + patch;
  const file = { filename: path, status: "removed", additions: 0, deletions: 0, sha: gitBlobSha(content) };

  it("is supplied when its lines are the blob at the merge base", async () => {
    const input = await fetch([file], raw, { contents: { [`${path}@${base}`]: { content } } });
    expect(input.files[0]).toMatchObject({ patch, deletions: 2, additions: 0 });
    expect(prepareReviewInput(input, { maxChars: 1000 }).coverage.complete).toBe(true);
  });

  it("is not proven when the merge base holds other content", async () => {
    const input = await fetch([file], raw, { contents: { [`${path}@${base}`]: { content: "one\n" } } });
    expect(input.files[0]).toMatchObject({ patch: undefined, unavailable: unavailableReasons.notProven });
  });
});

describe("seanb4t/mu-portal#241: a rename with no edit", () => {
  const file = JSON.parse(fixture("mu-portal-241-rename.files.json"));
  const section = fixture("mu-portal-241-rename.section.diff");

  it("is supplied as a rename note, with no base read", async () => {
    const input = await fetch([file], section);
    expect(input.reads).toEqual([]);
    expect(input.files[0].renameEvidence?.previousPath).toBe("openspec/changes/entry-view/design.md");
    const prepared = prepareReviewInput(input, { maxChars: 10_000 });
    expect(prepared.coverage.complete).toBe(true);
    expect(prepared.coverage.files[0].state).toBe("supplied");
    expect(prepared.diff).toContain(`Renamed ${file.previous_filename} to ${file.filename} with no change\n`);
  });

  it("rejects persisted evidence that was changed", async () => {
    const input = await fetch([file], section);
    input.files[0].renameEvidence = { ...input.files[0].renameEvidence!, previousPath: "other.md" };
    expect(prepareReviewInput(input, { maxChars: 10_000 }).coverage.files[0].state).toBe("unavailable");
  });

  it("gives the fixed reason when the rename also edits the file", async () => {
    const input = await fetch([{ ...file, additions: 1, deletions: 1 }], section.replace("similarity index 100%", "similarity index 90%"));
    expect(input.files[0].unavailable).toBe(unavailableReasons.renameEdit);
  });
});

describe("the fixed reasons", () => {
  const path = "src/a.bin";
  const header = `diff --git a/${path} b/${path}\n`;
  const cases: [string, Record<string, unknown>, string, string][] = [
    ["binary file", { status: "modified" }, header + "index 1111111..2222222 100644\nBinary files a/src/a.bin and b/src/a.bin differ\n", unavailableReasons.binary],
    ["mode change", { status: "modified" }, header + "old mode 100644\nnew mode 100755\n", unavailableReasons.mode],
    ["raw diff cut off", { status: "modified" }, "", unavailableReasons.cutOff],
  ];
  for (const [label, change, raw, reason] of cases) {
    it(`names ${label}`, async () => {
      const input = await fetch([{ filename: path, additions: 0, deletions: 0, sha: "3".repeat(40), ...change }], raw);
      expect(input.files[0].unavailable).toBe(reason);
    });
  }

  it("names a file over the size limit", async () => {
    const p = "src/big.ts";
    const raw = `diff --git a/${p} b/${p}\nindex 1111111..2222222 100644\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-a\n+b\n`;
    const input = await fetch([{ filename: p, status: "modified", additions: 0, deletions: 0, sha: "2".repeat(40) }], raw,
      { contents: { [`${p}@${base}`]: { tooLarge: true } } });
    expect(input.files[0].unavailable).toBe(unavailableReasons.tooLarge);
  });
});

describe("a section rebuilt from the files API", () => {
  const path = "src/new.ts";
  const file = { filename: path, previous_filename: "src/old.ts", status: "renamed", additions: 0, deletions: 0, sha: "3".repeat(40) };
  const head = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`;

  it("names the missing raw diff, not an edit", async () => {
    const input = await fetch([file], head + `${missingPatchText}\n`);
    expect(input.files[0].unavailable).toBe(unavailableReasons.cutOff);
  });

  it("does not match the text after a carriage return in a content line", async () => {
    const input = await fetch([file], `diff --git a/src/old.ts b/${path}\nsimilarity index 90%\n@@ -1 +1 @@\n+x\r${missingPatchText}\n`);
    expect(input.files[0].unavailable).toBe(unavailableReasons.renameEdit);
  });
});

describe("the patch budget of the fetch", () => {
  const added = (filename: string, chars: number) => ({
    filename, status: "added", additions: 1, deletions: 0, sha: "3".repeat(40), patch: `@@ -0,0 +1 @@\n+${"x".repeat(chars)}\n`,
  });
  const run = async (files: ReturnType<typeof added>[], readIgnored?: () => Promise<(path: string) => boolean>) =>
    (await fetchGitHubReviewInput({ expectedHead: head, maxPatchChars: 10_000, fetchDiff: async () => "", readIgnored,
      readJson: async suffix => suffix ? files : { head: { sha: head }, base: { sha: base }, changed_files: files.length },
    })).input.files.at(-1)!;
  const large = ["a", "b"].map(n => added(`static/${n}.md`, 4_000));
  const doc = added("docs/guide.md", 1_000);

  it("spends nothing on files that .octopusignore drops", async () => {
    expect((await run([...large, doc])).unavailable).toBe("File exceeds retained patch budget");
    expect((await run([...large, doc], async () => path => path.startsWith("static/"))).patch).toBe(doc.patch);
  });

  it("spends nothing on files that the default generated rules drop", async () => {
    const locks = ["a", "b", "c"].map(n => added(`${n}/yarn.lock`, 9_000));
    const source = added("src/main.ts", 9_000);
    expect((await run([...locks, source])).patch).toBe(source.patch);
  });
});

describe("the base read limits", () => {
  it(`reads at most ${MAX_BASE_READ_FILES} files`, async () => {
    const files = [], sections = [];
    for (let i = 0; i < MAX_BASE_READ_FILES + 2; i++) {
      const p = `src/f${i}.ts`;
      files.push({ filename: p, status: "modified", additions: 0, deletions: 0, sha: gitBlobSha("b\n") });
      sections.push(`diff --git a/${p} b/${p}\nindex ${gitBlobSha("a\n").slice(0, 9)}..${gitBlobSha("b\n").slice(0, 9)} 100644\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-a\n+b\n`);
    }
    const contents = Object.fromEntries(files.map(f => [`${f.filename}@${base}`, { content: "a\n" }]));
    const input = await fetch(files, sections.join(""), { contents });
    expect(input.reads.length).toBe(MAX_BASE_READ_FILES);
    expect(input.files.filter(f => f.patch !== undefined).length).toBe(MAX_BASE_READ_FILES);
    expect(input.files.filter(f => f.unavailable === unavailableReasons.tooLarge).length).toBe(2);
  });

  it("spends no read on a file that .octopusignore drops", async () => {
    const edit = (p: string) => ({
      file: { filename: p, status: "modified", additions: 0, deletions: 0, sha: gitBlobSha("b\n") },
      section: `diff --git a/${p} b/${p}\nindex ${gitBlobSha("a\n").slice(0, 9)}..${gitBlobSha("b\n").slice(0, 9)} 100644\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-a\n+b\n`,
    });
    // More ignored files than the limit come first, as the build output of engram#1008 did.
    const all = [...Array.from({ length: MAX_BASE_READ_FILES + 5 }, (_, i) => edit(`static/f${i}.js`)), edit("src/main.ts")];
    const reads: string[] = [];
    const input = (await fetchGitHubReviewInput({ expectedHead: head, maxPatchChars: 200_000,
      fetchDiff: async () => all.map(e => e.section).join(""),
      readJson: async suffix => suffix ? all.map(e => e.file) : { head: { sha: head }, base: { sha: base }, changed_files: all.length },
      readMergeBase: async () => base,
      readFile: async path => { reads.push(path); return { content: "a\n" }; },
      readIgnored: async ({ baseSha }) => { expect(baseSha).toBe(base); return path => path.startsWith("static/"); },
    })).input;
    expect(reads).toEqual(["src/main.ts"]);
    expect(input.files.at(-1)).toMatchObject({ path: "src/main.ts", deletions: 1, additions: 1 });
    expect(input.files.at(-1)!.patch).toBeDefined();
  });

  it("counts every file when the ignore rules cannot be read", async () => {
    const p = "src/a.ts";
    const raw = `diff --git a/${p} b/${p}\nindex ${gitBlobSha("a\n").slice(0, 9)}..${gitBlobSha("b\n").slice(0, 9)} 100644\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-a\n+b\n`;
    const input = (await fetchGitHubReviewInput({ expectedHead: head, maxPatchChars: 200_000,
      fetchDiff: async () => raw,
      readJson: async suffix => suffix ? [{ filename: p, status: "modified", additions: 0, deletions: 0, sha: gitBlobSha("b\n") }] : { head: { sha: head }, base: { sha: base }, changed_files: 1 },
      readMergeBase: async () => base,
      readFile: async () => ({ content: "a\n" }),
      readIgnored: async () => { throw new Error("contents API failed"); },
    })).input;
    expect(input.files[0].patch).toBeDefined();
  });

  it("caps one base read at 1,000,000 bytes", () => {
    expect(MAX_BASE_READ_BYTES).toBe(1_000_000);
  });

  it("stops a streamed body at the cap, with no content-length", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { pulled++; controller.enqueue(new Uint8Array(400_000).fill(97)); },
    });
    expect(await readReviewText(new Response(body), MAX_BASE_READ_BYTES)).toEqual({ tooLarge: true });
    expect(pulled).toBeLessThan(5);
  });

  it("returns a body under the cap and refuses one that is not UTF-8", async () => {
    expect(await readReviewText(new Response("a\nb\n"), MAX_BASE_READ_BYTES)).toEqual({ text: "a\nb\n" });
    await expect(readReviewText(new Response(new Uint8Array([0xff, 0xfe])), MAX_BASE_READ_BYTES)).rejects.toThrow();
  });
});
