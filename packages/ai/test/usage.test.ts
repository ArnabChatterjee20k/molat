import { describe, expect, it } from "vitest";
import {
  createAnthropicProvider,
  createGeminiProvider,
  createOpenAICompatibleProvider,
  meterProvider,
  MemoryUsageLedger,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
  ModelProviderError,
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

  it("lowers Gemini's limit to the remaining budget once that is below the model default", async () => {
    const ledger = new MemoryUsageLedger();
    await ledger.record("ws_1", { inputTokens: 80_000, outputTokens: 0, provider: "gemini", model: "m" });
    const fake = fakeFetch(fixture("gemini-text.sse"), { maxOutputLimit: 65_536 });
    const metered = meterProvider(createGeminiProvider({ apiKey: "k", fetch: fake.fetch }), {
      workspaceId: "ws_1",
      ledger,
      budget: { maxTokens: 100_000 },
    });
    await collect(metered.stream(request));
    expect(fake.calls[0]?.body.generationConfig).toEqual({ maxOutputTokens: 20_000 });
  });

  it("lowers another model's limit only below a value every model accepts", async () => {
    const ledger = new MemoryUsageLedger();
    await ledger.record("ws_1", { inputTokens: 995_000, outputTokens: 0, provider: "openai", model: "m" });
    const fake = fakeFetch(fixture("openai-text.sse"), { maxOutputLimit: 32_000 });
    const metered = meterProvider(createOpenAICompatibleProvider({ apiKey: "k", fetch: fake.fetch }), {
      workspaceId: "ws_1",
      ledger,
      budget: { maxTokens: 1_000_000 },
    });
    await collect(metered.stream({ ...request, model: "gpt-small" }));
    expect(fake.calls[0]?.body.max_completion_tokens).toBe(5000);
  });

  it("says when a provider rejects an output limit the budget set", async () => {
    const ledger = new MemoryUsageLedger();
    await ledger.record("ws_1", { inputTokens: 95_000, outputTokens: 0, provider: "openai", model: "m" });
    // A server whose real maximum is smaller than the configured default.
    const fake = fakeFetch(fixture("openai-text.sse"), { maxOutputLimit: 1000 });
    const metered = meterProvider(createOpenAICompatibleProvider({ apiKey: "k", fetch: fake.fetch }), {
      workspaceId: "ws_1",
      ledger,
      budget: { maxTokens: 100_000 },
    });
    const error = await collect(metered.stream(request)).catch((e) => e);
    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error.code).toBe("bad_request");
    expect(error.message).toContain("the workspace budget set the output limit to 5000");
    expect(error.fix).toContain("maxOutputTokens");
  });

  it("always sends the default model's own limit under a budget, which matches its maximum", async () => {
    const gemini = fakeFetch(fixture("gemini-text.sse"), { maxOutputLimit: 65_536 });
    const openai = fakeFetch(fixture("openai-text.sse"), { maxOutputLimit: 128_000 });
    const options = { workspaceId: "ws_1", ledger: new MemoryUsageLedger(), budget: { maxTokens: 2_000_000 } };
    await collect(meterProvider(createGeminiProvider({ apiKey: "k", fetch: gemini.fetch }), options).stream(request));
    await collect(meterProvider(createOpenAICompatibleProvider({ apiKey: "k", fetch: openai.fetch }), options).stream(request));
    expect(gemini.calls[0]?.body.generationConfig).toEqual({ maxOutputTokens: 65_536 });
    expect(openai.calls[0]?.body.max_completion_tokens).toBe(128_000);
  });

  it("changes nothing without a budget", async () => {
    const fake = fakeFetch(fixture("openai-text.sse"));
    const metered = meterProvider(createOpenAICompatibleProvider({ apiKey: "k", fetch: fake.fetch }), {
      workspaceId: "ws_1",
      ledger: new MemoryUsageLedger(),
      outputLimits: { "gpt-small": 32_000 },
    });
    await collect(metered.stream(request));
    await collect(metered.stream({ ...request, model: "gpt-small" }));
    expect(fake.calls.map((call) => call.body.max_completion_tokens)).toEqual([undefined, undefined]);
  });

  it("is a hard cap for another model: 50K left of 100K caps a configured model at 50K", async () => {
    const ledger = new MemoryUsageLedger();
    await ledger.record("ws_1", { inputTokens: 50_000, outputTokens: 0, provider: "openai", model: "m" });
    const fake = fakeFetch(fixture("openai-text.sse"), { maxOutputLimit: 128_000 });
    const metered = meterProvider(createOpenAICompatibleProvider({ apiKey: "k", fetch: fake.fetch }), {
      workspaceId: "ws_1",
      ledger,
      budget: { maxTokens: 100_000 },
      outputLimits: { "gpt-big": 128_000 },
    });
    await collect(metered.stream({ ...request, model: "gpt-big" }));
    expect(fake.calls[0]?.body.max_completion_tokens).toBe(50_000);
  });

  it("caps a configured model at its own limit when more budget is left", async () => {
    const ledger = new MemoryUsageLedger();
    await ledger.record("ws_1", { inputTokens: 940_000, outputTokens: 0, provider: "openai", model: "m" });
    const fake = fakeFetch(fixture("openai-text.sse"), { maxOutputLimit: 32_000 });
    const metered = meterProvider(createOpenAICompatibleProvider({ apiKey: "k", fetch: fake.fetch }), {
      workspaceId: "ws_1",
      ledger,
      budget: { maxTokens: 1_000_000 },
      outputLimits: { "gpt-small": 32_000 },
    });
    await collect(metered.stream({ ...request, model: "gpt-small", maxOutputTokens: 100_000 }));
    expect(fake.calls[0]?.body.max_completion_tokens).toBe(32_000);
  });

  it("caps an unconfigured model at 8192 under a budget, so it cannot overshoot", async () => {
    const ledger = new MemoryUsageLedger();
    await ledger.record("ws_1", { inputTokens: 50_000, outputTokens: 0, provider: "openai", model: "m" });
    const fake = fakeFetch(fixture("openai-text.sse"), { maxOutputLimit: 32_000 });
    const metered = meterProvider(createOpenAICompatibleProvider({ apiKey: "k", fetch: fake.fetch }), {
      workspaceId: "ws_1",
      ledger,
      budget: { maxTokens: 100_000 },
    });
    await collect(metered.stream({ ...request, model: "gpt-unknown" }));
    expect(fake.calls[0]?.body.max_completion_tokens).toBe(8192);
  });

  it("does not read a model id such as constructor as a configured output limit", async () => {
    const fake = fakeFetch(fixture("openai-text.sse"));
    const metered = meterProvider(createOpenAICompatibleProvider({ apiKey: "k", fetch: fake.fetch }), {
      workspaceId: "ws_1",
      ledger: new MemoryUsageLedger(),
      budget: { maxTokens: 100_000 },
      outputLimits: { "gpt-small": 32_000 },
    });
    await collect(metered.stream({ ...request, model: "constructor" }));
    expect(fake.calls[0]?.body.max_completion_tokens).toBe(8192);
  });

  it("uses a server's own defaultOutputLimit, as set for a smaller OpenAI-compatible model", async () => {
    const ledger = new MemoryUsageLedger();
    const fake = fakeFetch(fixture("openai-text.sse"), { maxOutputLimit: 8192 });
    const groq = createOpenAICompatibleProvider({ name: "groq", apiKey: "k", defaultOutputLimit: 8192, fetch: fake.fetch });
    const metered = meterProvider(groq, { workspaceId: "ws_1", ledger, budget: { maxTokens: 12_000 } });
    await collect(metered.stream(request));
    await ledger.record("ws_1", { inputTokens: 7000, outputTokens: 0, provider: "groq", model: "m" });
    await collect(metered.stream(request)); // 12000 - 18 - 7000 = 4982 left
    expect(fake.calls.map((call) => call.body.max_completion_tokens)).toEqual([8192, 4982]);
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
      defaultOutputLimit: 8192,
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

  it("shrinks a call's hold as its output is recorded, so it is not counted twice", async () => {
    const limits: Array<number | undefined> = [];
    let finishFirst!: () => void;
    const firstMayFinish = new Promise<void>((resolve) => (finishFirst = resolve));
    const gated: ModelProvider = {
      name: "gated",
      defaultModel: "m",
      defaultOutputLimit: 8192,
      async *stream(req) {
        limits.push(req.maxOutputTokens);
        if (limits.length === 1) {
          yield { type: "usage", inputTokens: 1000, outputTokens: 7000 };
          await firstMayFinish;
        }
        yield { type: "stop", reason: "end" };
      },
    };
    const ledger = new MemoryUsageLedger();
    const metered = meterProvider(gated, { workspaceId: "ws_1", ledger, budget: { maxTokens: 10_000 } });

    const first = metered.stream({ ...request, maxOutputTokens: 8000 })[Symbol.asyncIterator]();
    await first.next(); // 8000 recorded, of which 7000 was output from the 8000 held
    await collect(metered.stream({ ...request, maxOutputTokens: 8000 }));
    // 10000 - 8000 recorded - 1000 still held by the first call
    expect(limits).toEqual([8000, 1000]);
    finishFirst();
    while (!(await first.next()).done);
    expect(await ledger.hold("ws_1", 5000, 10_000)).toBe(2000);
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
      defaultOutputLimit: 8192,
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
