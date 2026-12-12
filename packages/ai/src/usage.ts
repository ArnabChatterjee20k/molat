// Usage metering per workspace, with a token budget that ends a run cleanly.

import { ModelProviderError } from "./errors.ts";
import type { ModelEvent, ModelProvider, ModelRequest, TokenUsage } from "./model.ts";

/** The output limit, under a budget, for a model whose maximum is not configured. Every supported model accepts it. */
const unknownModelOutputLimit = 8192;

/** Tokens one model call used, and which provider and model used them. */
export type UsageRecord = TokenUsage & { provider: string; model: string };

/** A record of each workspace's token use. Memory in tests, Postgres in molat-server. */
export interface UsageLedger {
  /** Tokens recorded so far (holds not included). */
  total(workspaceId: string): Promise<TokenUsage>;
  record(workspaceId: string, usage: UsageRecord): Promise<void>;
  /**
   * Atomically sets aside up to `tokens` of the budget for a call in flight, so concurrent calls
   * cannot each spend the same remainder. Grants `min(tokens, maxTokens - recorded - held)`, or 0.
   * A database ledger must do the check and the update in one transaction (row lock), and expire
   * holds after the request timeout so a crashed process does not keep them.
   */
  hold(workspaceId: string, tokens: number, maxTokens: number): Promise<number>;
  /** Returns tokens set aside by `hold` once the call has ended. */
  release(workspaceId: string, tokens: number): Promise<void>;
}

export class MemoryUsageLedger implements UsageLedger {
  readonly #totals = new Map<string, TokenUsage>();
  readonly #held = new Map<string, number>();

  async total(workspaceId: string): Promise<TokenUsage> {
    return { ...(this.#totals.get(workspaceId) ?? { inputTokens: 0, outputTokens: 0 }) };
  }

  async record(workspaceId: string, usage: UsageRecord): Promise<void> {
    const total = this.#totals.get(workspaceId) ?? { inputTokens: 0, outputTokens: 0 };
    this.#totals.set(workspaceId, {
      inputTokens: total.inputTokens + usage.inputTokens,
      outputTokens: total.outputTokens + usage.outputTokens,
    });
  }

  // No await between the check and the update, so it is atomic on one event loop.
  async hold(workspaceId: string, tokens: number, maxTokens: number): Promise<number> {
    const total = this.#totals.get(workspaceId) ?? { inputTokens: 0, outputTokens: 0 };
    const held = this.#held.get(workspaceId) ?? 0;
    const granted = Math.max(0, Math.min(tokens, maxTokens - sum(total) - held));
    if (granted > 0) this.#held.set(workspaceId, held + granted);
    return granted;
  }

  async release(workspaceId: string, tokens: number): Promise<void> {
    const held = (this.#held.get(workspaceId) ?? 0) - tokens;
    if (held > 0) this.#held.set(workspaceId, held);
    else this.#held.delete(workspaceId);
  }
}

export type UsageBudget = {
  /** Input plus output tokens the workspace may use in total. */
  maxTokens: number;
};

export type MeteredProviderOptions = {
  workspaceId: string;
  ledger: UsageLedger;
  budget?: UsageBudget;
  /** Maximum output tokens per model id, for models other than the provider's default. Used only under a budget. */
  outputLimits?: Record<string, number>;
};

/**
 * Wraps a provider so every call's usage is recorded in the ledger under the workspace.
 *
 * A budget is a hard cap. Under a budget every call is sent an explicit output limit, and the
 * same amount is held in the ledger first: the smallest of the caller's `maxOutputTokens`, the
 * model's maximum, and what is left after recorded usage and other calls' holds. The model's
 * maximum comes from `outputLimits`, or the provider's `defaultOutputLimit` for its default
 * model. For any other model it is 8192, so output from a model missing from `outputLimits` is
 * cut at 8192 tokens, reasoning included: configure `outputLimits` for the models you use.
 * The hold shrinks as output is recorded and the rest is released when the call ends. A call
 * ends with `stop: budget_exceeded` when nothing is left to hold, or mid-stream once recorded
 * usage reaches the cap (the request is aborted). If the provider rejects the limit the budget
 * set, the error says so. Prompts are not held, since their size is known only from the
 * provider's report, so concurrent calls can overshoot by their prompts.
 *
 * Without a budget, requests are sent unchanged and usage is only recorded.
 */
export function meterProvider(provider: ModelProvider, options: MeteredProviderOptions): ModelProvider {
  const { workspaceId, ledger, budget, outputLimits } = options;

  return {
    name: provider.name,
    defaultModel: provider.defaultModel,
    defaultOutputLimit: provider.defaultOutputLimit,
    async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
      const model = request.model ?? provider.defaultModel;
      const modelLimit =
        outputLimits?.[model] ?? (model === provider.defaultModel ? provider.defaultOutputLimit : unknownModelOutputLimit);
      const wanted = Math.min(request.maxOutputTokens ?? modelLimit, modelLimit);
      const granted = budget ? await ledger.hold(workspaceId, wanted, budget.maxTokens) : 0;
      let held = granted;
      if (budget && granted === 0) {
        yield { type: "stop", reason: "budget_exceeded" };
        return;
      }

      try {
        const controller = new AbortController();
        const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
        const metered: ModelRequest = { ...request, signal };
        const budgetSetLimit = budget !== undefined && granted !== request.maxOutputTokens;
        if (budget) metered.maxOutputTokens = granted;

        // Usage events are running totals for this call; the ledger gets the increments.
        let reported: TokenUsage = { inputTokens: 0, outputTokens: 0 };
        for await (const event of explainRejectedLimit(provider.stream(metered), budgetSetLimit ? granted : undefined)) {
          if (event.type !== "usage") {
            yield event;
            continue;
          }
          const increment: TokenUsage = {
            inputTokens: Math.max(0, event.inputTokens - reported.inputTokens),
            outputTokens: Math.max(0, event.outputTokens - reported.outputTokens),
          };
          reported = {
            inputTokens: Math.max(reported.inputTokens, event.inputTokens),
            outputTokens: Math.max(reported.outputTokens, event.outputTokens),
          };
          if (sum(increment) > 0) await ledger.record(workspaceId, { ...increment, provider: provider.name, model });
          // Output now recorded no longer needs holding; otherwise other calls would count it twice.
          const spentFromHold = Math.min(increment.outputTokens, held);
          if (spentFromHold > 0) {
            held -= spentFromHold;
            await ledger.release(workspaceId, spentFromHold);
          }
          yield event;
          // Re-read the ledger, so usage recorded by other calls counts too.
          if (budget && sum(await ledger.total(workspaceId)) >= budget.maxTokens) {
            // Leaving the loop closes the provider's stream; the abort stops the HTTP request too.
            controller.abort(new Error("usage budget exceeded"));
            yield { type: "stop", reason: "budget_exceeded" };
            return;
          }
        }
      } finally {
        if (held > 0) await ledger.release(workspaceId, held);
      }
    },
  };
}

/** Names the budget as the source of the output limit when a provider rejects the request. */
async function* explainRejectedLimit(events: AsyncIterable<ModelEvent>, limit: number | undefined): AsyncGenerator<ModelEvent> {
  try {
    yield* events;
  } catch (error) {
    if (limit === undefined || !(error instanceof ModelProviderError) || error.code !== "bad_request") throw error;
    throw new ModelProviderError({
      code: "bad_request",
      provider: error.provider,
      ...(error.status !== undefined ? { status: error.status } : {}),
      message: `${error.message.slice(error.provider.length + 2)} (the workspace budget set the output limit to ${limit})`,
      fix: "Set the model's maximum in outputLimits (or the provider's defaultOutputLimit for its default model), or pass maxOutputTokens within it.",
    });
  }
}

function sum(usage: TokenUsage): number {
  return usage.inputTokens + usage.outputTokens;
}
