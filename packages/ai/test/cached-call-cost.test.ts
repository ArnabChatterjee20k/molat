import { describe, expect, it } from "vitest";
import {
  createAnthropicProvider,
  createBedrockProvider,
  createGeminiProvider,
  createOpenAICompatibleProvider,
  createPriceTable,
  encodeBedrockCredentials,
  MemoryCostLedger,
  MemoryUsageLedger,
  meterCost,
  meterProvider,
  priceKey,
  type ModelProvider,
} from "../src/index.ts";
import { concat, converseEvent } from "./event-frames.ts";
import { collect, fakeFetch, fixture } from "./fake-fetch.ts";

const apiKey = "key-0123456789abcdef";
const request = { messages: [{ role: "user" as const, content: "Hi" }] };

/** A recorded stream with the usage of a cached call put in place of its own. */
function withUsage(name: string, from: string, to: string): string {
  const text = fixture(name);
  expect(text).toContain(from);
  return text.replaceAll(from, to);
}

// Every call has 1000 prompt tokens, 700 of them read from the cache.
const calls: Array<{ provider: ModelProvider; output: number; written: number }> = [
  {
    provider: createAnthropicProvider({
      apiKey,
      fetch: fakeFetch(
        withUsage("anthropic-text.sse", '"input_tokens": 25,', '"input_tokens": 100, "cache_read_input_tokens": 700, "cache_creation_input_tokens": 200,'),
      ).fetch,
    }),
    output: 15,
    written: 200,
  },
  {
    provider: createBedrockProvider({
      apiKey: encodeBedrockCredentials({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret-0123456789", region: "us-east-1" }),
      fetch: fakeFetch(
        concat(
          converseEvent("messageStop", { stopReason: "end_turn" }),
          converseEvent("metadata", { usage: { inputTokens: 100, outputTokens: 15, cacheReadInputTokens: 700, cacheWriteInputTokens: 200 } }),
        ),
      ).fetch,
    }),
    output: 15,
    written: 200,
  },
  {
    provider: createGeminiProvider({
      apiKey,
      fetch: fakeFetch(withUsage("gemini-text.sse", '"promptTokenCount": 9,', '"promptTokenCount": 1000,"cachedContentTokenCount": 700,')).fetch,
    }),
    output: 21,
    written: 0,
  },
  {
    provider: createOpenAICompatibleProvider({
      apiKey,
      fetch: fakeFetch(
        withUsage("openai-text.sse", '"prompt_tokens":12,', '"prompt_tokens":1000,').replace('"cached_tokens":0', '"cached_tokens":700'),
      ).fetch,
    }),
    output: 6,
    written: 0,
  },
];

describe.each(calls.map((call) => ({ ...call, name: call.provider.name })))("a cached call to $name", ({ provider, output, written }) => {
  it("costs the cache prices for its cached tokens", async () => {
    const ledger = new MemoryCostLedger();
    const prices = createPriceTable({
      [priceKey(provider.name, provider.defaultModel)]: { inputUsdPerMillion: 10, outputUsdPerMillion: 50, cacheReadUsdPerMillion: 1, cacheWriteUsdPerMillion: 12.5 },
    });
    const events = await collect(meterCost(provider, { scopeId: "a", ledger, prices, budget: { maxCostUsd: 100 } }).stream(request));
    const usage = events.filter((event) => event.type === "usage").at(-1);
    expect(usage).toEqual({ type: "usage", inputTokens: 1000, outputTokens: output, cacheReadTokens: 700, ...(written ? { cacheWriteTokens: written } : {}) });
    expect(await ledger.total("a")).toBe((300 - written) * 10 + 700 * 1 + written * 12.5 + output * 50);
  });

  it("counts all its prompt tokens against a token budget", async () => {
    const ledger = new MemoryUsageLedger();
    await collect(meterProvider(provider, { workspaceId: "w", ledger }).stream(request));
    expect(await ledger.total("w")).toEqual({ inputTokens: 1000, outputTokens: output });
  });
});

it("holds the prompt at the cache write price when that is the dearer one", async () => {
  const ledger = new MemoryCostLedger();
  const { provider } = calls[0]!;
  const prices = createPriceTable({ [priceKey(provider.name, provider.defaultModel)]: { inputUsdPerMillion: 10, outputUsdPerMillion: 0, cacheWriteUsdPerMillion: 20 } });
  // 1000 tokens cost 10,000 micro-USD as input and 20,000 as a cache write; the budget is 15,000.
  const metered = meterCost(provider, { scopeId: "a", ledger, prices, budget: { maxCostUsd: 0.015 }, estimatePromptTokens: () => 1000 });
  expect(await collect(metered.stream(request))).toEqual([{ type: "stop", reason: "budget_exceeded" }]);
});
