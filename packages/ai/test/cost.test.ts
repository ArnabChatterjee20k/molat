import { describe, expect, it } from "vitest";
import {
  costMicroUsd,
  createPriceTable,
  estimatePromptTokens,
  MemoryCostLedger,
  meterCost,
  ModelProviderError,
  priceKey,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
} from "../src/index.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { collect } from "./fake-fetch.ts";

const request: ModelRequest = { messages: [{ role: "user", content: "Hi" }] };
/** One token costs one micro-USD at $1 per million tokens. */
const onePerToken = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
const prices = createPriceTable({ [priceKey("stub", "m")]: onePerToken });

type Stub = ModelProvider & { seen: ModelRequest[] };

/** A provider that never touches the network: it reports `usage` after `gate`, then stops. */
function stubProvider(options: { usage?: Array<[number, number]>; gate?: Promise<void> } = {}): Stub {
  const seen: ModelRequest[] = [];
  const usage = options.usage ?? [[1000, 1500]];
  return {
    name: "stub",
    defaultModel: "m",
    defaultOutputLimit: 8192,
    seen,
    async *stream(req): AsyncGenerator<ModelEvent> {
      seen.push(req);
      await options.gate;
      for (const [inputTokens, outputTokens] of usage) {
        yield { type: "usage", inputTokens, outputTokens };
        yield { type: "text", text: "x" };
      }
      yield { type: "stop", reason: "end" };
    },
  };
}

describe("price table", () => {
  it("lets a later layer replace an earlier one key by key", () => {
    const table = createPriceTable(
      { "a/m": { inputUsdPerMillion: 3, outputUsdPerMillion: 15 }, "a/n": onePerToken },
      { "a/m": { inputUsdPerMillion: 2, outputUsdPerMillion: 10 } },
    );
    expect(table.get("a/m")).toEqual({ inputUsdPerMillion: 2, outputUsdPerMillion: 10 });
    expect(table.get("a/n")).toEqual(onePerToken);
    expect(table.get("constructor")).toBeUndefined();
  });

  it("rejects prices that are negative, not finite or not numbers", () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, "3" as unknown as number]) {
      expect(() => createPriceTable({ "a/m": { inputUsdPerMillion: bad, outputUsdPerMillion: 1 } })).toThrow(RangeError);
      expect(() => createPriceTable({ "a/m": { ...onePerToken, cacheReadUsdPerMillion: bad } })).toThrow(RangeError);
      expect(() => createPriceTable({ "a/m": { ...onePerToken, cacheWriteUsdPerMillion: bad } })).toThrow(RangeError);
    }
  });
});

describe("costMicroUsd", () => {
  it("prices input and output separately", () => {
    expect(costMicroUsd({ inputTokens: 1000, outputTokens: 500 }, { inputUsdPerMillion: 3, outputUsdPerMillion: 15 })).toBe(10_500);
  });

  it("prices cache reads and writes on their own, and at the input price when they have none", () => {
    const usage = { inputTokens: 1000, outputTokens: 10, cacheReadTokens: 600, cacheWriteTokens: 300 };
    const price = { inputUsdPerMillion: 10, outputUsdPerMillion: 50 };
    expect(costMicroUsd(usage, price)).toBe(10_500);
    expect(costMicroUsd(usage, { ...price, cacheReadUsdPerMillion: 1, cacheWriteUsdPerMillion: 12.5 })).toBe(100 * 10 + 600 + 300 * 12.5 + 500);
    // A free cache read is a price, not a missing one.
    expect(costMicroUsd(usage, { ...price, cacheReadUsdPerMillion: 0 })).toBe(4500);
  });

  it("never prices more cache tokens than the prompt has", () => {
    const price = { inputUsdPerMillion: 10, outputUsdPerMillion: 0, cacheReadUsdPerMillion: 1, cacheWriteUsdPerMillion: 20 };
    expect(costMicroUsd({ inputTokens: 100, outputTokens: 0, cacheReadTokens: 5000, cacheWriteTokens: 5000 }, price)).toBe(100);
  });

  it("rounds a fraction of a micro-dollar up, and float noise not at all", () => {
    expect(costMicroUsd({ inputTokens: 1, outputTokens: 0 }, { inputUsdPerMillion: 0.5, outputUsdPerMillion: 0 })).toBe(1);
    expect(costMicroUsd({ inputTokens: 1000, outputTokens: 0 }, { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0 })).toBe(150);
    expect(costMicroUsd({ inputTokens: 0, outputTokens: 0 }, onePerToken)).toBe(0);
  });
});

describe("estimatePromptTokens", () => {
  it("is at least a third of the UTF-8 bytes, counts every part, and grows with the prompt", () => {
    const text = "é".repeat(300); // 600 bytes
    const small = estimatePromptTokens({ messages: [{ role: "user", content: text }] });
    expect(small).toBeGreaterThanOrEqual(200);
    const large = estimatePromptTokens({
      system: "Be brief.",
      tools: [{ name: "t", inputSchema: { type: "object" } }],
      messages: [
        { role: "user", content: text },
        { role: "assistant", content: [{ type: "tool_call", id: "1", name: "t", input: { a: 1 } }] },
        { role: "user", content: [{ type: "tool_result", toolCallId: "1", toolName: "t", output: text }] },
      ],
    });
    expect(large).toBeGreaterThan(small * 2);
  });

  it("reads a few hundred KB of worst-case text within the time budget", () => {
    const hostile = { messages: [{ role: "user" as const, content: "[<*_`\u{1F600}".repeat(60_000) }] };
    estimatePromptTokens(hostile);
    const { ms } = timeFastest(() => estimatePromptTokens(hostile));
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("meterCost", () => {
  it("records what a call cost and returns its whole hold", async () => {
    const ledger = new MemoryCostLedger();
    const provider = stubProvider({ usage: [[1000, 1500]] });
    const metered = meterCost(provider, { scopeId: "actor_1", ledger, prices, budget: { maxCostUsd: 1 }, estimatePromptTokens: () => 900 });
    const events = await collect(metered.stream(request));
    expect(events.at(-1)).toEqual({ type: "stop", reason: "end" });
    expect(await ledger.total("actor_1")).toBe(2500);
    expect(await ledger.total("actor_2")).toBe(0);
    // Nothing stays held: the whole budget is available again.
    expect(await ledger.hold("actor_1", 1_000_000, 1_000_000)).toBe(997_500);
    expect(provider.seen[0]?.maxOutputTokens).toBe(8192);
  });

  it("refuses before sending when the prompt alone does not fit what is left", async () => {
    const ledger = new MemoryCostLedger();
    await ledger.record("actor_1", { costMicroUsd: 9500, provider: "stub", model: "m" });
    const provider = stubProvider();
    const metered = meterCost(provider, { scopeId: "actor_1", ledger, prices, budget: { maxCostUsd: 0.01 }, estimatePromptTokens: () => 600 });
    expect(await collect(metered.stream(request))).toEqual([{ type: "stop", reason: "budget_exceeded" }]);
    expect(provider.seen).toHaveLength(0);
    expect(await ledger.hold("actor_1", 1000, 10_000)).toBe(500);
  });

  it("refuses a prompt that leaves no room for one output token", async () => {
    const ledger = new MemoryCostLedger();
    const provider = stubProvider();
    const metered = meterCost(provider, { scopeId: "a", ledger, prices, budget: { maxCostUsd: 0.001 }, estimatePromptTokens: () => 1000 });
    expect(await collect(metered.stream(request))).toEqual([{ type: "stop", reason: "budget_exceeded" }]);
    expect(provider.seen).toHaveLength(0);
  });

  it("lowers the output limit to what the budget leaves after the prompt", async () => {
    const ledger = new MemoryCostLedger();
    const provider = stubProvider({ usage: [[1000, 50]] });
    const costly = createPriceTable({ "stub/m": { inputUsdPerMillion: 1, outputUsdPerMillion: 10 } });
    const metered = meterCost(provider, { scopeId: "a", ledger, prices: costly, budget: { maxCostUsd: 0.002 }, estimatePromptTokens: () => 1000 });
    await collect(metered.stream(request));
    // 2000 micro-USD, 1000 for the prompt, 1000 left at 10 per output token.
    expect(provider.seen[0]?.maxOutputTokens).toBe(100);
  });

  it("keeps a caller's smaller output limit", async () => {
    const provider = stubProvider();
    const metered = meterCost(provider, { scopeId: "a", ledger: new MemoryCostLedger(), prices, budget: { maxCostUsd: 1 }, estimatePromptTokens: () => 10 });
    await collect(metered.stream({ ...request, maxOutputTokens: 64 }));
    expect(provider.seen[0]?.maxOutputTokens).toBe(64);
  });

  it("holds prompts so concurrent calls stay within the budget", async () => {
    async function runFive(estimate: number) {
      const ledger = new MemoryCostLedger();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const provider = stubProvider({ usage: [[1000, 1500]], gate });
      const metered = meterCost(provider, { scopeId: "a", ledger, prices, budget: { maxCostUsd: 0.01 }, estimatePromptTokens: () => estimate });
      const calls = Array.from({ length: 5 }, () => collect(metered.stream({ ...request, maxOutputTokens: 2000 })));
      await new Promise((resolve) => setTimeout(resolve, 10));
      release();
      const results = await Promise.all(calls);
      return { sent: provider.seen.length, refused: results.filter((r) => r[0]?.type === "stop").length, spent: await ledger.total("a") };
    }

    // Each call holds 1000 for its prompt and 2000 for its output: three fit in 10000.
    const held = await runFive(1000);
    expect(held).toEqual({ sent: 3, refused: 2, spent: 7500 });
    expect(held.spent).toBeLessThanOrEqual(10_000);

    // Without the prompt in the hold, five calls are sent and together spend more than the budget.
    const unheld = await runFive(0);
    expect(unheld.sent).toBe(5);
    expect(unheld.spent).toBeGreaterThan(10_000);
  });

  it("ends the call and aborts the request once recorded cost reaches the budget", async () => {
    const ledger = new MemoryCostLedger();
    await ledger.record("a", { costMicroUsd: 400, provider: "stub", model: "m" });
    const provider = stubProvider({ usage: [[10, 300], [10, 600], [10, 700]] });
    const metered = meterCost(provider, { scopeId: "a", ledger, prices, budget: { maxCostUsd: 0.001 }, estimatePromptTokens: () => 10 });
    const events = await collect(metered.stream({ ...request, maxOutputTokens: 500 }));
    expect(events.at(-1)).toEqual({ type: "stop", reason: "budget_exceeded" });
    expect(events.filter((e) => e.type === "usage")).toHaveLength(2);
    expect(provider.seen[0]?.signal?.aborted).toBe(true);
    expect(await ledger.hold("a", 10_000, 10_000)).toBe(8990);
  });

  it("refuses when the prompt estimate is not a number", async () => {
    const provider = stubProvider();
    const metered = meterCost(provider, { scopeId: "a", ledger: new MemoryCostLedger(), prices, budget: { maxCostUsd: 1 }, estimatePromptTokens: () => Number.NaN });
    expect(await collect(metered.stream(request))).toEqual([{ type: "stop", reason: "budget_exceeded" }]);
    expect(provider.seen).toHaveLength(0);
  });

  it("refuses a model with no price rather than treating it as free", async () => {
    const provider = stubProvider();
    const metered = meterCost(provider, { scopeId: "a", ledger: new MemoryCostLedger(), prices, budget: { maxCostUsd: 1 } });
    const failure = await collect(metered.stream({ ...request, model: "unpriced" })).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ModelProviderError);
    expect((failure as ModelProviderError).code).toBe("bad_request");
    expect(provider.seen).toHaveLength(0);
  });

  it("does not resolve a model id such as constructor to a built-in price or limit", async () => {
    const provider = stubProvider();
    const metered = meterCost(provider, { scopeId: "a", ledger: new MemoryCostLedger(), prices: createPriceTable({ "stub/constructor": onePerToken }), budget: { maxCostUsd: 1 }, outputLimits: { m: 100 } });
    await collect(metered.stream({ ...request, model: "constructor" }));
    expect(provider.seen[0]?.maxOutputTokens).toBe(8192);
  });

  it("returns the hold when the provider throws", async () => {
    const ledger = new MemoryCostLedger();
    const failing: ModelProvider = {
      ...stubProvider(),
      async *stream() {
        throw new ModelProviderError({ code: "server", provider: "stub", message: "boom" });
      },
    };
    const metered = meterCost(failing, { scopeId: "a", ledger, prices, budget: { maxCostUsd: 1 }, estimatePromptTokens: () => 10 });
    await expect(collect(metered.stream(request))).rejects.toThrow(/boom/);
    expect(await ledger.hold("a", 1_000_000, 1_000_000)).toBe(1_000_000);
  });

  it("rejects a budget that is not a non-negative number", () => {
    for (const maxCostUsd of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => meterCost(stubProvider(), { scopeId: "a", ledger: new MemoryCostLedger(), prices, budget: { maxCostUsd } })).toThrow(RangeError);
    }
  });
});
