import { it, expect } from "bun:test";

// The harness runs the real reviewer with fake providers in its own process,
// because mock.module leaks across test files.
it("reviews a pull request under the rules file of its base commit", async () => {
  const child = Bun.spawn([process.execPath, "lib/__tests__/fixtures/review-follow-up-harness.ts", "--repo-config-ref"], {
    cwd: import.meta.dir + "/../..", stdout: "pipe", stderr: "pipe",
  });
  const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(exit, `${stdout}\n${stderr}`).toBe(0);
  expect(stdout).toContain("PASS a pull request that edits the rules file");
  expect(stdout).toContain("PASS a pull request that adds the rules file");
}, 60_000);
