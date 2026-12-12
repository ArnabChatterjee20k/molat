// Usage metering per workspace, with a token budget that ends a run cleanly.

import { defaultOutputLimit } from "./model.ts";
import type { ModelEvent, ModelProvider, ModelRequest, TokenUsage } from "./model.ts";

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
};

/**
 * Wraps a provider so every call's usage is recorded in the ledger under the workspace.
 *
 * With a budget, each call first holds its output limit in the ledger (the caller's
 * `maxOutputTokens`, or `defaultOutputLimit`), lowered to what is left after recorded usage and
 * other calls' holds; that is the limit sent to the provider, so it never exceeds what the
 * caller asked for or what every model accepts. A call ends with `stop: budget_exceeded`
 * when nothing is left to hold, or mid-stream once recorded usage reaches the cap (the request
 * is aborted). The hold is released when the call ends. Prompts are not held, since their size
 * is known only from the provider's report, so concurrent calls can overshoot by their prompts.
 */
export function meterProvider(provider: ModelProvider, options: MeteredProviderOptions): ModelProvider {
  const { workspaceId, ledger, budget } = options;

  return {
    name: provider.name,
    defaultModel: provider.defaultModel,
    async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
      const model = request.model ?? provider.defaultModel;
      const held = budget ? await ledger.hold(workspaceId, request.maxOutputTokens ?? defaultOutputLimit, budget.maxTokens) : 0;
      if (budget && held === 0) {
        yield { type: "stop", reason: "budget_exceeded" };
        return;
      }

      try {
        const controller = new AbortController();
        const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
        const metered: ModelRequest = budget ? { ...request, signal, maxOutputTokens: held } : { ...request, signal };

        // Usage events are running totals for this call; the ledger gets the increments.
        let reported: TokenUsage = { inputTokens: 0, outputTokens: 0 };
        for await (const event of provider.stream(metered)) {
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

function sum(usage: TokenUsage): number {
  return usage.inputTokens + usage.outputTokens;
}
