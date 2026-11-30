import { mock } from "bun:test";
import assert from "node:assert/strict";
mock.module("server-only", () => ({}));
mock.module("@/lib/cost", () => ({ isOrgOverSpendLimit: () => Promise.resolve(false) }));
mock.module("@/lib/ai-usage", () => ({ logAiUsage: () => Promise.resolve() }));
mock.module("@/lib/ai-client", () => ({ getEmbedModel: () => Promise.resolve("octopus-embed") }));

// The bodies LiteLLM sent on 2026-11-30 for a key over its budget, with the key suffix replaced.
const refusal = { error: {
  message: "Budget has been exceeded! Key=octopus (sk-...abcd) Current cost: 80.0172, Max budget: 80.0",
  type: "budget_exceeded", param: null, code: "422",
} };
const unavailable = { error: { message: "Service Unavailable", type: "server_error", param: null, code: "503" } };
const scenario = process.argv[2];
const answer = scenario === "embeddings-503" ? { status: 503, body: unavailable } : { status: 422, body: refusal };

const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json(answer.body, { status: answer.status }) });
process.env.OPENAI_API_KEY = "synthetic-platform";
process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
process.env.OCTOPUS_EMBED_PROVIDER = "openai";
process.env.OCTOPUS_EMBED_MODEL = "octopus-embed";
const { LlmBudgetExceededError } = await import("../../llm-budget");
const { safeErrorDetails } = await import("../../provider-failure");

const caught = async (call: () => Promise<unknown>): Promise<unknown> => {
  try { await call(); } catch (err) { return err; }
  assert.fail("the call did not fail");
};

try {
  if (scenario === "chat") {
    const { openaiProvider } = await import("../../providers/openai");
    const err = await caught(() => openaiProvider.create({ model: "octopus-review", maxTokens: 16, messages: [{ role: "user", content: "u" }] }));
    assert.ok(err instanceof LlmBudgetExceededError, `got ${String(err)}`);
    assert.ok(!String((err as Error).message).includes("sk-"));
  } else {
    const { createEmbeddings } = await import("../../embeddings");
    const err = await caught(() => createEmbeddings(["hello"]));
    if (scenario === "embeddings") {
      assert.ok(err instanceof LlmBudgetExceededError, `got ${String(err)}`);
      assert.ok(!String((err as Error).message).includes("sk-"));
      assert.equal(safeErrorDetails(err).category, "llm_budget_exceeded");
    } else {
      assert.ok(!(err instanceof LlmBudgetExceededError));
      assert.equal(safeErrorDetails(err).category, undefined);
      assert.equal(safeErrorDetails(err).status, 503);
    }
  }
  console.log(`PASS ${scenario}`);
} finally { server.stop(true); }
