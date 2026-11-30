import { describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";

describe("LiteLLM budget refusal", () => {
  for (const scenario of ["embeddings", "chat", "embeddings-503"]) {
    it(scenario, async () => {
      const child = Bun.spawn([process.execPath, fileURLToPath(new URL("./fixtures/budget-refusal-harness.ts", import.meta.url)), scenario], {
        cwd: process.cwd(), stdout: "pipe", stderr: "pipe",
      });
      const deadline = setTimeout(() => child.kill("SIGKILL"), 10_000);
      try {
        const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        expect(code, `${stdout}\n${stderr}`).toBe(0);
        expect(stdout).toContain(`PASS ${scenario}`);
      } finally { clearTimeout(deadline); }
    }, 15_000);
  }

  it("names the used-up budget in the check run for a refused embeddings call and a refused review call", async () => {
    const child = Bun.spawn([process.execPath, "lib/__tests__/fixtures/review-follow-up-harness.ts", "--budget-refusal"], {
      cwd: import.meta.dir + "/../..", stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, `${stdout}\n${stderr}`).toBe(0);
    expect(stdout).toContain("PASS budget refusal at embeddings");
    expect(stdout).toContain("PASS budget refusal at review");
  }, 60_000);
});
