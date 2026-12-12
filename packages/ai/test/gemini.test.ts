import { describe, expect, it } from "vitest";
import { createGeminiProvider, ModelProviderError, type ModelEvent } from "../src/index.ts";
import { collect, fakeFetch, fixture } from "./fake-fetch.ts";

const apiKey = "AIza-test-0123456789abcdef";

describe("Gemini adapter", () => {
  it("streams text and usage from CRLF-framed chunks; thinking tokens count as output", async () => {
    const fake = fakeFetch(fixture("gemini-text.sse"), { crlf: true, chunkSize: 5 });
    const provider = createGeminiProvider({ apiKey, fetch: fake.fetch });
    const events = await collect(provider.stream({ messages: [{ role: "user", content: "Hi" }] }));
    expect(events).toEqual<ModelEvent[]>([
      { type: "text", text: "Hello" },
      { type: "usage", inputTokens: 9, outputTokens: 1 },
      { type: "text", text: " there, world." },
      { type: "usage", inputTokens: 9, outputTokens: 21 },
      { type: "stop", reason: "end", providerReason: "STOP" },
    ]);
    expect(fake.calls[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse",
    );
    expect(fake.calls[0]?.headers["x-goog-api-key"]).toBe(apiKey);
  });

  it("emits a function call with its thought signature, skips thought text, and stops with tool_calls", async () => {
    const provider = createGeminiProvider({ apiKey, fetch: fakeFetch(fixture("gemini-function-call.sse")).fetch });
    const events = await collect(provider.stream({ messages: [{ role: "user", content: "Weather?" }] }));
    expect(events).toEqual<ModelEvent[]>([
      { type: "tool_call", id: "fc_1", name: "get_weather", input: { location: "Paris" }, providerMetadata: { thoughtSignature: "CiQBVKhc7pq2" } },
      { type: "usage", inputTokens: 40, outputTokens: 12 },
      { type: "stop", reason: "tool_calls", providerReason: "STOP" },
    ]);
  });

  it("sends the signature back with the call, and the result as a functionResponse", async () => {
    const fake = fakeFetch(fixture("gemini-text.sse"));
    const provider = createGeminiProvider({ apiKey, fetch: fake.fetch });
    await collect(
      provider.stream({
        system: "Be brief.",
        maxOutputTokens: 64,
        tools: [{ name: "get_weather", description: "Weather", inputSchema: { type: "object", additionalProperties: false } }],
        messages: [
          { role: "user", content: "Weather?" },
          {
            role: "assistant",
            content: [{ type: "reasoning", text: "hidden", providerMetadata: { signature: "s" } }, { type: "tool_call", id: "fc_1", name: "get_weather", input: { location: "Paris" }, providerMetadata: { thoughtSignature: "sig" } }],
          },
          { role: "user", content: [{ type: "tool_result", toolCallId: "fc_1", toolName: "get_weather", output: "Sunny" }] },
        ],
      }),
    );
    expect(fake.calls[0]?.body).toEqual({
      systemInstruction: { parts: [{ text: "Be brief." }] },
      generationConfig: { maxOutputTokens: 64 },
      tools: [
        {
          functionDeclarations: [
            { name: "get_weather", description: "Weather", parametersJsonSchema: { type: "object", additionalProperties: false } },
          ],
        },
      ],
      contents: [
        { role: "user", parts: [{ text: "Weather?" }] },
        { role: "model", parts: [{ functionCall: { id: "fc_1", name: "get_weather", args: { location: "Paris" } }, thoughtSignature: "sig" }] },
        { role: "user", parts: [{ functionResponse: { id: "fc_1", name: "get_weather", response: { output: "Sunny" } } }] },
      ],
    });
  });

  it("stops with content_filter when the prompt is blocked", async () => {
    const provider = createGeminiProvider({ apiKey, fetch: fakeFetch(fixture("gemini-blocked.sse")).fetch });
    const events = await collect(provider.stream({ messages: [{ role: "user", content: "..." }] }));
    expect(events.at(-1)).toEqual({ type: "stop", reason: "content_filter", providerReason: "SAFETY" });
  });

  it("maps a 400 error body to bad_request without the key", async () => {
    const body = JSON.stringify({ error: { code: 400, message: `API key not valid: ${apiKey}`, status: "INVALID_ARGUMENT" } });
    const provider = createGeminiProvider({ apiKey, fetch: fakeFetch(body, { status: 400 }).fetch });
    const error = await collect(provider.stream({ messages: [{ role: "user", content: "Hi" }] })).catch((e) => e);
    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error.code).toBe("bad_request");
    expect(error.message).not.toContain(apiKey);
  });
});
