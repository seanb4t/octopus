/**
 * LiteLLM refused a call because the key used up its budget. The message is
 * fixed: the refusal text of LiteLLM names the key and the spend.
 */
export class LlmBudgetExceededError extends Error {
  readonly status = 422;
  constructor() {
    super("The LLM budget of the key is used up.");
    this.name = "LlmBudgetExceededError";
  }
}

/**
 * The LiteLLM budget refusal as the OpenAI SDK raises it: `type` is `budget_exceeded`, or HTTP 422 with the
 * message text as a second signal. It reads plain fields and never throws, because it runs in a catch path.
 */
export function isBudgetRefusal(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { type, status, message } = err as { type?: unknown; status?: unknown; message?: unknown };
  return type === "budget_exceeded" || (status === 422 && typeof message === "string" && message.includes("Budget has been exceeded"));
}

/** The typed error for a budget refusal, or the error unchanged. */
export const asBudgetError = (err: unknown): unknown => (isBudgetRefusal(err) ? new LlmBudgetExceededError() : err);
