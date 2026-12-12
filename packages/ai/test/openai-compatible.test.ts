import { describe, expect, it } from "vitest";
import { createOpenAICompatibleProvider, ModelProviderError, type ModelEvent } from "../src/index.ts";
import { collect, fakeFetch, fixture } from "./fake-fetch.ts";

const apiKey = "sk-proj-test-0123456789abcdef";

describe("OpenAI-compatible adapter", () => {
  it("streams text split mid-character, then usage from the final chunk, then stop", async () => {
    const fake = fakeFetch(fixture("openai-text.sse"), { chunkSize: 2 });
    const provider = createOpenAICompatibleProvider({ apiKey, fetch: fake.fetch });
    const events = await collect(provider.stream({ messages: [{ role: "user", content: "Hi" }] }));
    expect(events).toEqual<ModelEvent[]>([
      { type: "text", text: "Hello" },
      { type: "text", text: ", café 🎉" },
      { type: "usage", inputTokens: 12, outputTokens: 6 },
      { type: "stop", reason: "end", providerReason: "stop" },
    ]);
  });

  it("assembles parallel tool calls from argument fragments", async () => {
    const provider = createOpenAICompatibleProvider({ apiKey, fetch: fakeFetch(fixture("openai-tool-calls.sse")).fetch });
    const events = await collect(provider.stream({ messages: [{ role: "user", content: "Weather and time?" }] }));
    expect(events).toEqual<ModelEvent[]>([
      { type: "tool_call", id: "call_abc", name: "get_weather", input: { location: "Paris" } },
      { type: "tool_call", id: "call_def", name: "get_time", input: { zone: "CET" } },
      { type: "usage", inputTokens: 80, outputTokens: 31 },
      { type: "stop", reason: "tool_calls", providerReason: "tool_calls" },
    ]);
  });

  it("sends the documented request shape, with tool results as tool messages", async () => {
    const fake = fakeFetch(fixture("openai-text.sse"));
    const provider = createOpenAICompatibleProvider({ apiKey, fetch: fake.fetch });
    await collect(
      provider.stream({
        system: "Be brief.",
        maxOutputTokens: 50,
        temperature: 0.2,
        tools: [{ name: "get_weather", inputSchema: { type: "object" } }],
        messages: [
          { role: "user", content: "Weather?" },
          { role: "assistant", content: [{ type: "reasoning", text: "hidden", providerMetadata: { signature: "s" } }, { type: "text", text: "Checking." }, { type: "tool_call", id: "call_1", name: "get_weather", input: { city: "Paris" } }] },
          { role: "user", content: [{ type: "tool_result", toolCallId: "call_1", toolName: "get_weather", output: "Sunny" }, { type: "text", text: "Thanks" }] },
        ],
      }),
    );
    const [call] = fake.calls;
    expect(call?.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(call?.headers.authorization).toBe(`Bearer ${apiKey}`);
    expect(call?.body).toEqual({
      model: "gpt-6.3-astra",
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 50,
      temperature: 0.2,
      tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }],
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Weather?" },
        {
          role: "assistant",
          content: "Checking.",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }],
        },
        { role: "tool", tool_call_id: "call_1", content: "Sunny" },
        { role: "user", content: "Thanks" },
      ],
    });
  });

  it("reaches Azure OpenAI with an api-key header and api-version query", async () => {
    const fake = fakeFetch(fixture("openai-text.sse"));
    const provider = createOpenAICompatibleProvider({
      name: "azure-openai",
      apiKey,
      authHeader: "api-key",
      baseUrl: "https://example.openai.azure.com/openai/v1",
      query: { "api-version": "preview" },
      fetch: fake.fetch,
    });
    await collect(provider.stream({ model: "my-deployment", messages: [{ role: "user", content: "Hi" }] }));
    expect(fake.calls[0]?.url).toBe("https://example.openai.azure.com/openai/v1/chat/completions?api-version=preview");
    expect(fake.calls[0]?.headers["api-key"]).toBe(apiKey);
    expect(fake.calls[0]?.headers.authorization).toBeUndefined();
  });

  it("reaches a keyless local server (Ollama) with max_tokens and no usage option", async () => {
    const fake = fakeFetch(fixture("openai-text.sse"));
    const provider = createOpenAICompatibleProvider({
      name: "ollama",
      baseUrl: "http://localhost:11434/v1",
      defaultModel: "llama3.3",
      maxTokensField: "max_tokens",
      includeUsage: false,
      fetch: fake.fetch,
    });
    await collect(provider.stream({ maxOutputTokens: 20, messages: [{ role: "user", content: "Hi" }] }));
    expect(fake.calls[0]?.headers.authorization).toBeUndefined();
    expect(fake.calls[0]?.body).toMatchObject({ model: "llama3.3", max_tokens: 20 });
    expect(fake.calls[0]?.body.stream_options).toBeUndefined();
  });

  it("redacts the key from an HTTP error and maps 429", async () => {
    const body = JSON.stringify({ error: { message: `Rate limit for key ${apiKey}`, type: "rate_limit_error" } });
    const provider = createOpenAICompatibleProvider({ apiKey, fetch: fakeFetch(body, { status: 429 }).fetch });
    const error = await collect(provider.stream({ messages: [{ role: "user", content: "Hi" }] })).catch((e) => e);
    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error.code).toBe("rate_limited");
    expect(error.message).not.toContain(apiKey);
  });

  it("reports a stream cut before any finish_reason", async () => {
    const cut = fixture("openai-text.sse").split("\n\n").slice(0, 2).join("\n\n");
    const provider = createOpenAICompatibleProvider({ apiKey, fetch: fakeFetch(cut).fetch });
    const error = await collect(provider.stream({ messages: [{ role: "user", content: "Hi" }] })).catch((e) => e);
    expect(error.code).toBe("stream_interrupted");
  });
});
