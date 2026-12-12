import { describe, expect, it } from "vitest";
import {
  createAnthropicProvider,
  createOpenAICompatibleProvider,
  meterProvider,
  MemoryUsageLedger,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
} from "../src/index.ts";
import { collect, fakeFetch, fixture } from "./fake-fetch.ts";

const request: ModelRequest = { messages: [{ role: "user", content: "Hi" }] };

describe("meterProvider", () => {
  it("records each call's usage once per workspace, from running totals", async () => {
    const ledger = new MemoryUsageLedger();
    const anthropic = createAnthropicProvider({ apiKey: "k", fetch: fakeFetch(fixture("anthropic-text.sse")).fetch });
    const metered = meterProvider(anthropic, { workspaceId: "ws_1", ledger });

    const events = await collect(metered.stream(request));
    expect(events.at(-1)).toEqual({ type: "stop", reason: "end", providerReason: "end_turn" });
    expect(await ledger.total("ws_1")).toEqual({ inputTokens: 25, outputTokens: 15 });

    await collect(metered.stream(request));
    expect(await ledger.total("ws_1")).toEqual({ inputTokens: 50, outputTokens: 30 });
    expect(await ledger.total("ws_2")).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it("does not call the provider once the budget is spent", async () => {
    const ledger = new MemoryUsageLedger();
    await ledger.record("ws_1", { inputTokens: 900, outputTokens: 100, provider: "anthropic", model: "m" });
    const fake = fakeFetch(fixture("anthropic-text.sse"));
    const metered = meterProvider(createAnthropicProvider({ apiKey: "k", fetch: fake.fetch }), {
      workspaceId: "ws_1",
      ledger,
      budget: { maxTokens: 1000 },
    });
    expect(await collect(metered.stream(request))).toEqual([{ type: "stop", reason: "budget_exceeded" }]);
    expect(fake.calls).toHaveLength(0);
  });

  it("caps output to the remaining budget", async () => {
    const ledger = new MemoryUsageLedger();
    await ledger.record("ws_1", { inputTokens: 900, outputTokens: 0, provider: "openai", model: "m" });
    const fake = fakeFetch(fixture("openai-text.sse"));
    const metered = meterProvider(createOpenAICompatibleProvider({ apiKey: "k", fetch: fake.fetch }), {
      workspaceId: "ws_1",
      ledger,
      budget: { maxTokens: 1000 },
    });
    await collect(metered.stream({ ...request, maxOutputTokens: 4096 }));
    expect(fake.calls[0]?.body.max_completion_tokens).toBe(100);
  });

  it("never asks for more output than the model allows, however large the budget", async () => {
    // claude-opus-5-5 allows at most 128K output tokens; the fake endpoint rejects more, as the API does.
    const fake = fakeFetch(fixture("anthropic-text.sse"), { maxOutputLimit: 128_000 });
    const metered = meterProvider(createAnthropicProvider({ apiKey: "k", fetch: fake.fetch }), {
      workspaceId: "ws_1",
      ledger: new MemoryUsageLedger(),
      budget: { maxTokens: 2_000_000 },
    });
    const events = await collect(metered.stream(request));
    expect(events.at(-1)).toMatchObject({ type: "stop", reason: "end" });
    expect(fake.calls[0]?.body.max_tokens).toBe(8192);
  });

  it("caps output to a small remaining budget even when the caller set no limit", async () => {
    const ledger = new MemoryUsageLedger();
    await ledger.record("ws_1", { inputTokens: 1990, outputTokens: 0, provider: "openai", model: "m" });
    const fake = fakeFetch(fixture("openai-text.sse"));
    const metered = meterProvider(createOpenAICompatibleProvider({ apiKey: "k", fetch: fake.fetch }), {
      workspaceId: "ws_1",
      ledger,
      budget: { maxTokens: 2000 },
    });
    await collect(metered.stream(request));
    expect(fake.calls[0]?.body.max_completion_tokens).toBe(10);
  });

  it("holds budget for calls in flight, so concurrent calls cannot each spend the same remainder", async () => {
    const limits: Array<number | undefined> = [];
    let finishFirst!: () => void;
    const firstMayFinish = new Promise<void>((resolve) => (finishFirst = resolve));
    const gated: ModelProvider = {
      name: "gated",
      defaultModel: "m",
      async *stream(req) {
        limits.push(req.maxOutputTokens);
        if (limits.length === 1) {
          yield { type: "text", text: "working" };
          await firstMayFinish;
        }
        yield { type: "usage", inputTokens: 10, outputTokens: 10 };
        yield { type: "stop", reason: "end" };
      },
    };
    const ledger = new MemoryUsageLedger();
    const metered = meterProvider(gated, { workspaceId: "ws_1", ledger, budget: { maxTokens: 10_000 } });

    const first = metered.stream({ ...request, maxOutputTokens: 8000 })[Symbol.asyncIterator]();
    await first.next(); // the first call is now in flight, holding 8000
    const second = await collect(metered.stream({ ...request, maxOutputTokens: 8000 }));
    expect(limits).toEqual([8000, 2000]);
    expect(second.at(-1)).toEqual({ type: "stop", reason: "end" });

    finishFirst();
    while (!(await first.next()).done);
    // Both holds are released once the calls end; only recorded usage remains.
    await collect(metered.stream({ ...request, maxOutputTokens: 8000 }));
    expect(limits[2]).toBe(8000);
    expect(await ledger.total("ws_1")).toEqual({ inputTokens: 30, outputTokens: 30 });
  });

  it("refuses a call while other calls in flight hold the whole remainder", async () => {
    const ledger = new MemoryUsageLedger();
    expect(await ledger.hold("ws_1", 500, 500)).toBe(500);
    const fake = fakeFetch(fixture("openai-text.sse"));
    const metered = meterProvider(createOpenAICompatibleProvider({ apiKey: "k", fetch: fake.fetch }), {
      workspaceId: "ws_1",
      ledger,
      budget: { maxTokens: 500 },
    });
    expect(await collect(metered.stream(request))).toEqual([{ type: "stop", reason: "budget_exceeded" }]);
    expect(fake.calls).toHaveLength(0);
  });

  it("stops a stream cleanly mid-way when usage crosses the budget, and aborts the request", async () => {
    let seenSignal: AbortSignal | undefined;
    let providerClosed = false;
    const scripted: ModelProvider = {
      name: "scripted",
      defaultModel: "m",
      async *stream(req) {
        seenSignal = req.signal;
        try {
          yield { type: "usage", inputTokens: 40, outputTokens: 0 };
          yield { type: "text", text: "one" };
          yield { type: "usage", inputTokens: 40, outputTokens: 70 };
          yield { type: "text", text: "two" };
          yield { type: "stop", reason: "end" };
        } finally {
          providerClosed = true;
        }
      },
    };
    const ledger = new MemoryUsageLedger();
    const metered = meterProvider(scripted, { workspaceId: "ws_1", ledger, budget: { maxTokens: 100 } });

    const events = await collect(metered.stream(request));
    expect(events).toEqual<ModelEvent[]>([
      { type: "usage", inputTokens: 40, outputTokens: 0 },
      { type: "text", text: "one" },
      { type: "usage", inputTokens: 40, outputTokens: 70 },
      { type: "stop", reason: "budget_exceeded" },
    ]);
    expect(seenSignal?.aborted).toBe(true);
    expect(providerClosed).toBe(true);
    expect(await ledger.total("ws_1")).toEqual({ inputTokens: 40, outputTokens: 70 });
  });

  it("still honours the caller's abort signal", async () => {
    const controller = new AbortController();
    const fake = fakeFetch(fixture("anthropic-tool-use.sse"));
    const metered = meterProvider(createAnthropicProvider({ apiKey: "k", fetch: fake.fetch }), {
      workspaceId: "ws_1",
      ledger: new MemoryUsageLedger(),
      budget: { maxTokens: 1_000_000 },
    });
    const reason = new Error("stop");
    const error = await (async () => {
      for await (const event of metered.stream({ ...request, signal: controller.signal })) {
        if (event.type === "text") controller.abort(reason);
      }
    })().catch((e) => e);
    expect(error).toBe(reason);
  });
});
