// Usage metering per workspace, with a token budget that ends a run cleanly.

import type { ModelEvent, ModelProvider, ModelRequest, TokenUsage } from "./model.ts";

/** Tokens one model call used, and which provider and model used them. */
export type UsageRecord = TokenUsage & { provider: string; model: string };

/** A record of each workspace's token use. Memory in tests, Postgres in molat-server. */
export interface UsageLedger {
  total(workspaceId: string): Promise<TokenUsage>;
  record(workspaceId: string, usage: UsageRecord): Promise<void>;
}

export class MemoryUsageLedger implements UsageLedger {
  readonly #totals = new Map<string, TokenUsage>();

  async total(workspaceId: string): Promise<TokenUsage> {
    return { ...(this.#totals.get(workspaceId) ?? { inputTokens: 0, outputTokens: 0 }) };
  }

  async record(workspaceId: string, usage: UsageRecord): Promise<void> {
    const total = await this.total(workspaceId);
    this.#totals.set(workspaceId, {
      inputTokens: total.inputTokens + usage.inputTokens,
      outputTokens: total.outputTokens + usage.outputTokens,
    });
  }
}

/** An output limit small enough for every supported model to accept. */
const safeOutputLimit = 4096;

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
 * Wraps a provider so every call is recorded in the ledger under the workspace, and a call
 * ends with `stop: budget_exceeded` once the workspace's budget is spent: before the request
 * is sent, or mid-stream as soon as reported usage crosses the cap (the request is aborted).
 * Output is also capped to the remaining budget (when the caller set a limit, or the remainder
 * is small), so providers that report usage only at the end overshoot by at most the prompt
 * plus the provider's own default output limit.
 */
export function meterProvider(provider: ModelProvider, options: MeteredProviderOptions): ModelProvider {
  const { workspaceId, ledger, budget } = options;

  return {
    name: provider.name,
    defaultModel: provider.defaultModel,
    async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
      const model = request.model ?? provider.defaultModel;
      let spent = budget ? sum(await ledger.total(workspaceId)) : 0;
      if (budget && spent >= budget.maxTokens) {
        yield { type: "stop", reason: "budget_exceeded" };
        return;
      }

      const controller = new AbortController();
      const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
      const capped: ModelRequest = { ...request, signal };
      if (budget) {
        const remaining = budget.maxTokens - spent;
        // Without a caller limit, cap only when the remainder is a limit every model accepts.
        if (request.maxOutputTokens !== undefined) capped.maxOutputTokens = Math.min(request.maxOutputTokens, remaining);
        else if (remaining <= safeOutputLimit) capped.maxOutputTokens = remaining;
      }

      // Usage events are running totals for this call; the ledger gets the increments.
      let reported: TokenUsage = { inputTokens: 0, outputTokens: 0 };
      for await (const event of provider.stream(capped)) {
        if (event.type !== "usage") {
          yield event;
          continue;
        }
        const increment: TokenUsage = {
          inputTokens: Math.max(0, event.inputTokens - reported.inputTokens),
          outputTokens: Math.max(0, event.outputTokens - reported.outputTokens),
        };
        reported = { inputTokens: Math.max(reported.inputTokens, event.inputTokens), outputTokens: Math.max(reported.outputTokens, event.outputTokens) };
        if (sum(increment) > 0) {
          await ledger.record(workspaceId, { ...increment, provider: provider.name, model });
          spent += sum(increment);
        }
        yield event;
        if (budget && spent >= budget.maxTokens) {
          // Leaving the loop closes the provider's stream; the abort stops the HTTP request too.
          controller.abort(new Error("usage budget exceeded"));
          yield { type: "stop", reason: "budget_exceeded" };
          return;
        }
      }
    },
  };
}

function sum(usage: TokenUsage): number {
  return usage.inputTokens + usage.outputTokens;
}
