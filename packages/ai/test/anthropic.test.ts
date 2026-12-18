import { describe, expect, it } from "vitest";
import { createAnthropicProvider, ModelProviderError, type ModelEvent } from "../src/index.ts";
import { collect, fakeFetch, fixture } from "./fake-fetch.ts";

const apiKey = "sk-ant-test-0123456789abcdef";

describe("Anthropic adapter", () => {
  it("streams text, cumulative usage and the stop reason from the documented text stream", async () => {
    const fake = fakeFetch(fixture("anthropic-text.sse"));
    const provider = createAnthropicProvider({ apiKey, fetch: fake.fetch });
    const events = await collect(provider.stream({ messages: [{ role: "user", content: "Hello" }] }));
    expect(events).toEqual<ModelEvent[]>([
      { type: "usage", inputTokens: 25, outputTokens: 1 },
      { type: "text", text: "Hello" },
      { type: "text", text: "!" },
      { type: "usage", inputTokens: 25, outputTokens: 15 },
      { type: "stop", reason: "end", providerReason: "end_turn" },
    ]);
  });

  it("assembles a tool call from partial JSON deltas", async () => {
    const fake = fakeFetch(fixture("anthropic-tool-use.sse"), { chunkSize: 3 });
    const provider = createAnthropicProvider({ apiKey, fetch: fake.fetch });
    const events = await collect(provider.stream({ messages: [{ role: "user", content: "Weather?" }] }));
    const text = events.flatMap((e) => (e.type === "text" ? [e.text] : [])).join("");
    expect(text).toBe("Okay, let's check the weather for San Francisco, CA:");
    expect(events.filter((e) => e.type !== "text")).toEqual<ModelEvent[]>([
      { type: "usage", inputTokens: 472, outputTokens: 2 },
      { type: "tool_call", id: "toolu_01T1x1fJ34qAmk2tNTrN7Up6", name: "get_weather", input: { location: "San Francisco, CA" } },
      { type: "usage", inputTokens: 472, outputTokens: 89 },
      { type: "stop", reason: "tool_calls", providerReason: "tool_use" },
    ]);
  });

  it("sends the documented request shape", async () => {
    const fake = fakeFetch(fixture("anthropic-text.sse"));
    const provider = createAnthropicProvider({ apiKey, fetch: fake.fetch, baseUrl: "https://proxy.example/" });
    await collect(
      provider.stream({
        system: "Be brief.",
        maxOutputTokens: 100,
        tools: [{ name: "get_weather", description: "Weather", inputSchema: { type: "object", properties: {} } }],
        messages: [
          { role: "user", content: "Weather in Paris?" },
          { role: "assistant", content: [{ type: "tool_call", id: "toolu_1", name: "get_weather", input: { city: "Paris" } }] },
          { role: "user", content: [{ type: "tool_result", toolCallId: "toolu_1", toolName: "get_weather", output: "Sunny", isError: false }] },
        ],
      }),
    );
    const [call] = fake.calls;
    expect(call?.url).toBe("https://proxy.example/v1/messages");
    expect(call?.headers["x-api-key"]).toBe(apiKey);
    expect(call?.headers["anthropic-version"]).toBe("2026-10-21");
    expect(call?.body).toEqual({
      model: "claude-opus-5-5",
      max_tokens: 100,
      stream: true,
      system: "Be brief.",
      tools: [{ name: "get_weather", description: "Weather", input_schema: { type: "object", properties: {} } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Weather in Paris?" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Paris" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Sunny" }] },
      ],
    });
  });

  it("does not send temperature, which API version 2026-10-21 rejects", async () => {
    const fake = fakeFetch(fixture("anthropic-text.sse"));
    const provider = createAnthropicProvider({ apiKey, fetch: fake.fetch });
    await collect(provider.stream({ temperature: 0.2, messages: [{ role: "user", content: "Hi" }] }));
    expect(fake.calls[0]?.body).not.toHaveProperty("temperature");
  });

  it("emits thinking and redacted thinking as reasoning events, in order, with what must go back", async () => {
    const provider = createAnthropicProvider({ apiKey, fetch: fakeFetch(fixture("anthropic-thinking-tool-use.sse"), { chunkSize: 4 }).fetch });
    const events = await collect(provider.stream({ messages: [{ role: "user", content: "Weather in Paris?" }] }));
    expect(events).toEqual<ModelEvent[]>([
      { type: "usage", inputTokens: 120, outputTokens: 1 },
      {
        type: "reasoning",
        text: "The user wants the weather.\nI should call get_weather.",
        providerMetadata: { signature: "EqQBCgIYAhIM1gbcDa9GJwZA2b3hGgxBdjrkzLoky3dl1pkiMOYds..." },
      },
      { type: "reasoning", text: "", providerMetadata: { redactedData: "EmwKAhgBEgy3va3pzix/LafPsn4aDFIT2Xlxh0L5L8rLVyIwxtE3rAFBa8cr3qpP..." } },
      { type: "tool_call", id: "toolu_01A", name: "get_weather", input: { location: "Paris" } },
      { type: "usage", inputTokens: 120, outputTokens: 64 },
      { type: "stop", reason: "tool_calls", providerReason: "tool_use" },
    ]);
  });

  it("sends thinking blocks back unchanged and in order with the tool call", async () => {
    const fake = fakeFetch(fixture("anthropic-text.sse"));
    const provider = createAnthropicProvider({ apiKey, fetch: fake.fetch });
    await collect(
      provider.stream({
        messages: [
          { role: "user", content: "Weather in Paris?" },
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "Call the tool.", providerMetadata: { signature: "sig-1" } },
              { type: "reasoning", text: "", providerMetadata: { redactedData: "opaque" } },
              { type: "reasoning", text: "From another provider, no signature" },
              { type: "tool_call", id: "toolu_01A", name: "get_weather", input: { location: "Paris" } },
            ],
          },
          { role: "user", content: [{ type: "tool_result", toolCallId: "toolu_01A", toolName: "get_weather", output: "Sunny" }] },
        ],
      }),
    );
    expect(fake.calls[0]?.body.messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Call the tool.", signature: "sig-1" },
        { type: "redacted_thinking", data: "opaque" },
        { type: "tool_use", id: "toolu_01A", name: "get_weather", input: { location: "Paris" } },
      ],
    });
  });

  it("throws an overloaded error sent mid-stream", async () => {
    const provider = createAnthropicProvider({ apiKey, fetch: fakeFetch(fixture("anthropic-overloaded.sse")).fetch });
    const error = await collect(provider.stream({ messages: [{ role: "user", content: "Hi" }] })).catch((e) => e);
    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error.code).toBe("overloaded");
  });

  it("maps HTTP 401 to an auth error and never repeats the key", async () => {
    const body = JSON.stringify({ type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${apiKey}` } });
    const provider = createAnthropicProvider({ apiKey, fetch: fakeFetch(body, { status: 401 }).fetch });
    const error = await collect(provider.stream({ messages: [{ role: "user", content: "Hi" }] })).catch((e) => e);
    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error.code).toBe("auth");
    expect(error.status).toBe(401);
    expect(error.message).toContain("invalid x-api-key [redacted]");
    expect(error.message).not.toContain(apiKey);
    expect(error.fix).toMatch(/API key/);
  });

  it("reports a stream cut before message_stop", async () => {
    const cut = fixture("anthropic-text.sse").split("event: message_delta")[0]!;
    const provider = createAnthropicProvider({ apiKey, fetch: fakeFetch(cut).fetch });
    const error = await collect(provider.stream({ messages: [{ role: "user", content: "Hi" }] })).catch((e) => e);
    expect(error.code).toBe("stream_interrupted");
  });

  it("stops when the signal aborts and throws the signal's reason", async () => {
    const fake = fakeFetch(fixture("anthropic-tool-use.sse"));
    const provider = createAnthropicProvider({ apiKey, fetch: fake.fetch });
    const controller = new AbortController();
    const reason = new Error("person pressed stop");
    const seen: ModelEvent[] = [];
    const error = await (async () => {
      for await (const event of provider.stream({ messages: [{ role: "user", content: "Hi" }], signal: controller.signal })) {
        seen.push(event);
        if (event.type === "text") controller.abort(reason);
      }
    })().catch((e) => e);
    expect(error).toBe(reason);
    expect(seen.filter((e) => e.type === "text")).toHaveLength(1);
    expect(seen.some((e) => e.type === "stop")).toBe(false);
  });

  it("releases the connection when the consumer stops early", async () => {
    const fake = fakeFetch(fixture("anthropic-tool-use.sse"));
    const provider = createAnthropicProvider({ apiKey, fetch: fake.fetch });
    for await (const event of provider.stream({ messages: [{ role: "user", content: "Hi" }] })) {
      if (event.type === "text") break;
    }
    expect(fake.bodyCancelled).toBe(true);
  });
  it("masks an API key that crosses the 500-character cut of an error body", async () => {
    const longKey = `sk-ant-${"Zq9".repeat(40)}`;
    const text = `${"x".repeat(450)}${longKey}${"y".repeat(100)}`;
    for (const body of [JSON.stringify({ error: { message: text } }), text]) {
      const provider = createAnthropicProvider({ apiKey: longKey, fetch: fakeFetch(body, { status: 400 }).fetch });
      const failure = await collect(provider.stream({ messages: [{ role: "user", content: "Hi" }] })).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ModelProviderError);
      expect((failure as ModelProviderError).message).toContain("[redacted]");
      expect((failure as ModelProviderError).message).not.toContain(longKey.slice(0, 12));
    }
  });
});
