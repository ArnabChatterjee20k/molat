// Cost budgets: what a call costs in money, and a hold on the ledger before it is sent.

import { ModelProviderError } from "./errors.ts";
import type { ModelEvent, ModelProvider, ModelRequest, TokenUsage } from "./model.ts";
import { partsOf } from "./model.ts";
import { explainRejectedLimit, modelOutputLimit } from "./output-limit.ts";

/** What one model charges, in US dollars per million tokens. */
export type ModelPrice = {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  /** For prompt tokens read from the provider's cache. The input price when absent. */
  cacheReadUsdPerMillion?: number;
  /** For prompt tokens written to the provider's cache. The input price when absent. */
  cacheWriteUsdPerMillion?: number;
};

/** Prices by `provider/model` key (see `priceKey`). */
export type PriceTable = ReadonlyMap<string, ModelPrice>;

export function priceKey(provider: string, model: string): string {
  return `${provider}/${model}`;
}

/**
 * Builds a price table from entries keyed `provider/model`. Later layers replace earlier ones
 * key by key, so an operator's table can be overridden by a workspace's. There are no built-in
 * prices: they change, and a wrong one is worse than a refusal.
 */
export function createPriceTable(...layers: Array<Record<string, ModelPrice>>): PriceTable {
  const table = new Map<string, ModelPrice>();
  for (const layer of layers) {
    for (const [key, price] of Object.entries(layer)) {
      const { inputUsdPerMillion, outputUsdPerMillion, cacheReadUsdPerMillion, cacheWriteUsdPerMillion } = price;
      const cachePrices = [cacheReadUsdPerMillion, cacheWriteUsdPerMillion].filter((value) => value !== undefined);
      if (![inputUsdPerMillion, outputUsdPerMillion, ...cachePrices].every(isPrice)) {
        throw new RangeError(`Price for "${key.slice(0, 100)}" must be finite, non-negative numbers of US dollars per million tokens.`);
      }
      table.set(key, {
        inputUsdPerMillion,
        outputUsdPerMillion,
        ...(cacheReadUsdPerMillion !== undefined ? { cacheReadUsdPerMillion } : {}),
        ...(cacheWriteUsdPerMillion !== undefined ? { cacheWriteUsdPerMillion } : {}),
      });
    }
  }
  return table;
}

function isPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** The cost of `usage` in millionths of a US dollar, rounded up to a whole unit. */
export function costMicroUsd(usage: TokenUsage, price: ModelPrice): number {
  // One token at $1 per million tokens costs exactly 1 micro-USD. Round off float noise before rounding up.
  // Cache tokens are part of the input, so a report of more than the whole input is cut to it.
  const read = Math.min(usage.cacheReadTokens ?? 0, usage.inputTokens);
  const written = Math.min(usage.cacheWriteTokens ?? 0, usage.inputTokens - read);
  const exact =
    (usage.inputTokens - read - written) * price.inputUsdPerMillion +
    read * (price.cacheReadUsdPerMillion ?? price.inputUsdPerMillion) +
    written * (price.cacheWriteUsdPerMillion ?? price.inputUsdPerMillion) +
    usage.outputTokens * price.outputUsdPerMillion;
  return Math.ceil(Math.round(exact * 1e6) / 1e6);
}

/** What one call cost, and which provider and model it ran on. */
export type CostRecord = { costMicroUsd: number; provider: string; model: string };

/** A record of what each actor or session has spent. Memory in tests, Postgres in molat-server. */
export interface CostLedger {
  /** Micro-USD recorded so far (holds not included). */
  total(scopeId: string): Promise<number>;
  record(scopeId: string, entry: CostRecord): Promise<void>;
  /**
   * Atomically sets aside up to `amountMicroUsd` of the budget for a call in flight. Grants
   * `min(amount, maxMicroUsd - recorded - held)`, or 0. A database ledger must do the check and
   * the update in one transaction (row lock) and expire holds after the request timeout.
   */
  hold(scopeId: string, amountMicroUsd: number, maxMicroUsd: number): Promise<number>;
  /** Returns an amount set aside by `hold` once it is no longer needed. */
  release(scopeId: string, amountMicroUsd: number): Promise<void>;
}

export class MemoryCostLedger implements CostLedger {
  readonly #totals = new Map<string, number>();
  readonly #held = new Map<string, number>();

  async total(scopeId: string): Promise<number> {
    return this.#totals.get(scopeId) ?? 0;
  }

  async record(scopeId: string, entry: CostRecord): Promise<void> {
    this.#totals.set(scopeId, (this.#totals.get(scopeId) ?? 0) + entry.costMicroUsd);
  }

  // No await between the check and the update, so it is atomic on one event loop.
  async hold(scopeId: string, amountMicroUsd: number, maxMicroUsd: number): Promise<number> {
    const held = this.#held.get(scopeId) ?? 0;
    const granted = Math.max(0, Math.min(amountMicroUsd, maxMicroUsd - (this.#totals.get(scopeId) ?? 0) - held));
    if (granted > 0) this.#held.set(scopeId, held + granted);
    return granted;
  }

  async release(scopeId: string, amountMicroUsd: number): Promise<void> {
    const held = (this.#held.get(scopeId) ?? 0) - amountMicroUsd;
    if (held > 0) this.#held.set(scopeId, held);
    else this.#held.delete(scopeId);
  }
}

/**
 * A rough prompt size in tokens, for holds. It reads each character as up to three UTF-8 bytes
 * and a token as three bytes, so it overshoots for ordinary text, and adds a fixed amount per
 * message and part. Runs in time linear in the request.
 */
export function estimatePromptTokens(request: ModelRequest): number {
  let bytes = 0;
  let overhead = 0;
  if (request.system) bytes += utf8Length(request.system);
  if (request.tools?.length) bytes += utf8Length(JSON.stringify(request.tools));
  for (const message of request.messages) {
    overhead += 8;
    for (const part of partsOf(message)) {
      overhead += 8;
      switch (part.type) {
        case "text":
        case "reasoning":
          bytes += utf8Length(part.text);
          break;
        case "tool_call":
          bytes += utf8Length(part.name) + utf8Length(JSON.stringify(part.input ?? null));
          break;
        case "tool_result":
          bytes += utf8Length(part.output) + utf8Length(part.toolName);
          break;
      }
    }
  }
  return Math.ceil(bytes / 3) + overhead;
}

/** At most the UTF-8 length: one UTF-16 unit is never more than three bytes. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
  }
  return bytes;
}

export type CostMeteredProviderOptions = {
  /** The actor or session the budget belongs to. */
  scopeId: string;
  ledger: CostLedger;
  prices: PriceTable;
  budget: { maxCostUsd: number };
  /** Maximum output tokens per model id, for models other than the provider's default. */
  outputLimits?: Record<string, number>;
  /** Defaults to `estimatePromptTokens`. */
  estimatePromptTokens?: (request: ModelRequest) => number;
};

/**
 * Wraps a provider so a call is held against a cost budget before it is sent.
 *
 * The hold is the estimated prompt cost plus the cost of the output limit. When the whole hold
 * does not fit in what is left, the output limit is lowered to what does; when not even the
 * prompt and one output token fit, nothing is sent and the call ends with `stop: budget_exceeded`.
 * Concurrent calls therefore cannot overshoot by their prompts, up to the estimate's accuracy.
 * The hold shrinks as the provider reports usage, which is priced and recorded, and the rest is
 * released when the call ends. A call also ends with `budget_exceeded` mid-stream once recorded
 * cost reaches the budget. A model with no entry in `prices` is refused with `bad_request`
 * rather than treated as free.
 */
export function meterCost(provider: ModelProvider, options: CostMeteredProviderOptions): ModelProvider {
  const { scopeId, ledger, prices, outputLimits } = options;
  const estimate = options.estimatePromptTokens ?? estimatePromptTokens;
  const maxMicroUsd = Math.round(options.budget.maxCostUsd * 1e6);
  if (!Number.isFinite(maxMicroUsd) || maxMicroUsd < 0) {
    throw new RangeError("budget.maxCostUsd must be a finite, non-negative number of US dollars.");
  }

  return {
    name: provider.name,
    defaultModel: provider.defaultModel,
    defaultOutputLimit: provider.defaultOutputLimit,
    async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
      const model = request.model ?? provider.defaultModel;
      const price = prices.get(priceKey(provider.name, model));
      if (!price) {
        throw new ModelProviderError({
          code: "bad_request",
          provider: provider.name,
          message: `no price configured for model "${model.slice(0, 100)}"`,
          fix: "Add the model to the price table under its provider/model key, or remove the cost budget.",
        });
      }

      const modelLimit = modelOutputLimit(provider, model, outputLimits);
      const wantedOutput = Math.min(request.maxOutputTokens ?? modelLimit, modelLimit);
      // An estimate that is not a number cannot be held against the budget, so it is treated as too large.
      const estimated = estimate(request);
      const promptTokens = Number.isFinite(estimated) ? Math.max(0, estimated) : Number.MAX_SAFE_INTEGER;
      // How much of the prompt gets cached is known only afterwards, so the hold uses the dearer of the two prices.
      const promptPrice = Math.max(price.inputUsdPerMillion, price.cacheWriteUsdPerMillion ?? 0);
      const promptCost = costMicroUsd({ inputTokens: promptTokens, outputTokens: 0 }, { ...price, inputUsdPerMillion: promptPrice });
      const wantedHold = promptCost + costMicroUsd({ inputTokens: 0, outputTokens: wantedOutput }, price);
      const granted = await ledger.hold(scopeId, wantedHold, maxMicroUsd);
      let held = granted;

      let allowedOutput = 0;
      if (granted >= wantedHold) allowedOutput = wantedOutput;
      else if (granted > promptCost && price.outputUsdPerMillion > 0) {
        allowedOutput = Math.min(wantedOutput, Math.floor((granted - promptCost) / price.outputUsdPerMillion));
      }
      if (allowedOutput < 1) {
        if (granted > 0) await ledger.release(scopeId, granted);
        yield { type: "stop", reason: "budget_exceeded" };
        return;
      }

      try {
        const controller = new AbortController();
        const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
        const metered: ModelRequest = { ...request, signal, maxOutputTokens: allowedOutput };

        // Usage events are running totals for this call; the ledger gets what they add to its cost.
        let reported: TokenUsage = { inputTokens: 0, outputTokens: 0 };
        let recordedCost = 0;
        const limitWasLowered = allowedOutput !== request.maxOutputTokens;
        for await (const event of explainRejectedLimit(provider.stream(metered), limitWasLowered ? allowedOutput : undefined, "cost budget")) {
          if (event.type !== "usage") {
            yield event;
            continue;
          }
          reported = {
            inputTokens: Math.max(reported.inputTokens, event.inputTokens),
            outputTokens: Math.max(reported.outputTokens, event.outputTokens),
            cacheReadTokens: Math.max(reported.cacheReadTokens ?? 0, event.cacheReadTokens ?? 0),
            cacheWriteTokens: Math.max(reported.cacheWriteTokens ?? 0, event.cacheWriteTokens ?? 0),
          };
          const increment = Math.max(0, costMicroUsd(reported, price) - recordedCost);
          if (increment > 0) {
            recordedCost += increment;
            await ledger.record(scopeId, { costMicroUsd: increment, provider: provider.name, model });
            // Cost now recorded no longer needs holding; otherwise other calls would count it twice.
            const spentFromHold = Math.min(increment, held);
            if (spentFromHold > 0) {
              held -= spentFromHold;
              await ledger.release(scopeId, spentFromHold);
            }
          }
          yield event;
          // Re-read the ledger, so cost recorded by other calls counts too.
          if ((await ledger.total(scopeId)) >= maxMicroUsd) {
            controller.abort(new Error("cost budget exceeded"));
            yield { type: "stop", reason: "budget_exceeded" };
            return;
          }
        }
      } finally {
        if (held > 0) await ledger.release(scopeId, held);
      }
    },
  };
}
