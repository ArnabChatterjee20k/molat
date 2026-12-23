import { describe, expect, it } from "vitest";
import { createBedrockProvider, encodeBedrockCredentials, ModelProviderError, type ModelEvent } from "../src/index.ts";
import { concat, converseEvent, exceptionFrame, message } from "./event-frames.ts";
import { collect, fakeFetch } from "./fake-fetch.ts";

const credentials = { accessKeyId: "AKIDTESTEXAMPLE1234", secretAccessKey: "s3cr3t/AbCdEfGhIjKlMnOpQrStUvWxYz+0123456", region: "us-east-1" };
const apiKey = encodeBedrockCredentials(credentials);
const now = () => new Date("2026-01-01T00:00:00Z");
const prompt = { messages: [{ role: "user" as const, content: "Hi" }] };

function provider(body: Uint8Array | string, options: { status?: number; chunkSize?: number; key?: string } = {}) {
  const fake = fakeFetch(body, { chunkSize: 11, ...options });
  return { fake, provider: createBedrockProvider({ apiKey: options.key ?? apiKey, fetch: fake.fetch, now }) };
}

const textStream = concat(
  converseEvent("messageStart", { role: "assistant" }),
  converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Hello" } }),
  converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: " wörld" } }),
  converseEvent("contentBlockStop", { contentBlockIndex: 0 }),
  converseEvent("messageStop", { stopReason: "end_turn" }),
  converseEvent("metadata", { usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 }, metrics: { latencyMs: 100 } }),
);

describe("Bedrock adapter", () => {
  it("streams text, then usage, then the stop that arrives before the usage", async () => {
    const { provider: bedrock } = provider(textStream);
    expect(await collect(bedrock.stream(prompt))).toEqual<ModelEvent[]>([
      { type: "text", text: "Hello" },
      { type: "text", text: " wörld" },
      { type: "usage", inputTokens: 12, outputTokens: 7 },
      { type: "stop", reason: "end", providerReason: "end_turn" },
    ]);
  });

  it("signs the request with SigV4 and keeps the secret out of it", async () => {
    const { fake, provider: bedrock } = provider(textStream);
    await collect(bedrock.stream({ ...prompt, model: "anthropic.claude-3-5-sonnet-20240620-v1:0" }));
    const [call] = fake.calls;
    expect(call?.url).toBe("https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-5-sonnet-20240620-v1%3A0/converse-stream");
    expect(call?.headers["x-amz-date"]).toBe("20260101T000000Z");
    expect(call?.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDTESTEXAMPLE1234\/20260101\/us-east-1\/bedrock\/aws4_request, SignedHeaders=accept;content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    expect(JSON.stringify(call?.headers)).not.toContain(credentials.secretAccessKey);
    expect(call?.headers["x-amz-security-token"]).toBeUndefined();
  });

  it("signs the session token when there is one", async () => {
    const key = encodeBedrockCredentials({ ...credentials, sessionToken: "FwoGZXIvYXdz" });
    const { fake, provider: bedrock } = provider(textStream, { key });
    await collect(bedrock.stream(prompt));
    expect(fake.calls[0]?.headers["x-amz-security-token"]).toBe("FwoGZXIvYXdz");
    expect(fake.calls[0]?.headers.authorization).toContain("SignedHeaders=accept;content-type;host;x-amz-date;x-amz-security-token");
  });

  it("sends the Converse request shape", async () => {
    const { fake, provider: bedrock } = provider(textStream);
    await collect(
      bedrock.stream({
        system: "Be brief.",
        maxOutputTokens: 100,
        temperature: 0.2,
        tools: [{ name: "get_weather", description: "Weather", inputSchema: { type: "object", properties: {} } }],
        messages: [
          { role: "user", content: "Weather in Paris?" },
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "think", providerMetadata: { signature: "sig" } },
              { type: "reasoning", text: "", providerMetadata: { redactedData: "cmVk" } },
              { type: "reasoning", text: "from elsewhere" },
              { type: "tool_call", id: "tu_1", name: "get_weather", input: { city: "Paris" } },
            ],
          },
          { role: "user", content: [{ type: "tool_result", toolCallId: "tu_1", toolName: "get_weather", output: "Sunny", isError: true }] },
        ],
      }),
    );
    expect(fake.calls[0]?.body).toEqual({
      system: [{ text: "Be brief." }],
      inferenceConfig: { maxTokens: 100, temperature: 0.2 },
      toolConfig: { tools: [{ toolSpec: { name: "get_weather", description: "Weather", inputSchema: { json: { type: "object", properties: {} } } } }] },
      messages: [
        { role: "user", content: [{ text: "Weather in Paris?" }] },
        {
          role: "assistant",
          content: [
            { reasoningContent: { reasoningText: { text: "think", signature: "sig" } } },
            { reasoningContent: { redactedContent: "cmVk" } },
            { toolUse: { toolUseId: "tu_1", name: "get_weather", input: { city: "Paris" } } },
          ],
        },
        { role: "user", content: [{ toolResult: { toolUseId: "tu_1", content: [{ text: "Sunny" }], status: "error" } }] },
      ],
    });
    expect(fake.calls[0]?.headers.accept).toBe("application/vnd.amazon.eventstream");
  });

  it("assembles a tool call from partial JSON deltas and stops with tool_calls", async () => {
    const stream = concat(
      converseEvent("messageStart", { role: "assistant" }),
      converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Checking." } }),
      converseEvent("contentBlockStop", { contentBlockIndex: 0 }),
      converseEvent("contentBlockStart", { contentBlockIndex: 1, start: { toolUse: { toolUseId: "tooluse_1", name: "get_weather" } } }),
      converseEvent("contentBlockDelta", { contentBlockIndex: 1, delta: { toolUse: { input: '{"city":' } } }),
      converseEvent("contentBlockDelta", { contentBlockIndex: 1, delta: { toolUse: { input: '"Paris"}' } } }),
      converseEvent("contentBlockStop", { contentBlockIndex: 1 }),
      converseEvent("messageStop", { stopReason: "tool_use" }),
      converseEvent("metadata", { usage: { inputTokens: 40, outputTokens: 20 } }),
    );
    const { provider: bedrock } = provider(stream, { chunkSize: 3 });
    expect(await collect(bedrock.stream(prompt))).toEqual<ModelEvent[]>([
      { type: "text", text: "Checking." },
      { type: "tool_call", id: "tooluse_1", name: "get_weather", input: { city: "Paris" } },
      { type: "usage", inputTokens: 40, outputTokens: 20 },
      { type: "stop", reason: "tool_calls", providerReason: "tool_use" },
    ]);
  });

  it("gives a tool call with no input an empty object", async () => {
    const stream = concat(
      converseEvent("contentBlockStart", { contentBlockIndex: 0, start: { toolUse: { toolUseId: "t", name: "now" } } }),
      converseEvent("contentBlockStop", { contentBlockIndex: 0 }),
      converseEvent("messageStop", { stopReason: "tool_use" }),
    );
    const events = await collect(provider(stream).provider.stream(prompt));
    expect(events[0]).toEqual({ type: "tool_call", id: "t", name: "now", input: {} });
  });

  it("emits reasoning with its signature, and redacted reasoning whole", async () => {
    const stream = concat(
      converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { text: "Let me " } } }),
      converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { text: "think." } } }),
      converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { signature: "EqoB" } } }),
      converseEvent("contentBlockStop", { contentBlockIndex: 0 }),
      converseEvent("contentBlockDelta", { contentBlockIndex: 1, delta: { reasoningContent: { redactedContent: "cmVkYWN0ZWQ=" } } }),
      converseEvent("contentBlockStop", { contentBlockIndex: 1 }),
      converseEvent("messageStop", { stopReason: "end_turn" }),
    );
    expect(await collect(provider(stream).provider.stream(prompt))).toEqual<ModelEvent[]>([
      { type: "reasoning", text: "Let me think.", providerMetadata: { signature: "EqoB" } },
      { type: "reasoning", text: "", providerMetadata: { redactedData: "cmVkYWN0ZWQ=" } },
      { type: "stop", reason: "end", providerReason: "end_turn" },
    ]);
  });

  it("counts cache reads and writes as input, and ignores malformed counts", async () => {
    const stream = concat(
      converseEvent("messageStop", { stopReason: "end_turn" }),
      converseEvent("metadata", { usage: { inputTokens: 10, outputTokens: "x", cacheReadInputTokens: 100, cacheWriteInputTokens: 5 } }),
    );
    const events = await collect(provider(stream).provider.stream(prompt));
    expect(events[0]).toEqual({ type: "usage", inputTokens: 115, outputTokens: 0, cacheReadTokens: 100, cacheWriteTokens: 5 });
  });

  it("maps stop reasons, and keeps an unknown or built-in-looking one as other", async () => {
    const reasons: Array<[string, string]> = [
      ["max_tokens", "max_tokens"],
      ["stop_sequence", "stop_sequence"],
      ["guardrail_intervened", "content_filter"],
      ["content_filtered", "content_filter"],
      ["something_new", "other"],
      ["constructor", "other"],
    ];
    for (const [providerReason, reason] of reasons) {
      const events = await collect(provider(converseEvent("messageStop", { stopReason: providerReason })).provider.stream(prompt));
      expect(events).toEqual([{ type: "stop", reason, providerReason }]);
    }
  });

  it("ignores event types it does not know", async () => {
    const stream = concat(converseEvent("somethingNew", { a: 1 }), converseEvent("messageStop", { stopReason: "end_turn" }));
    expect(await collect(provider(stream).provider.stream(prompt))).toEqual([{ type: "stop", reason: "end", providerReason: "end_turn" }]);
  });

  describe("failures", () => {
    it("maps exception frames to error codes, and masks the secret in their text", async () => {
      const cases: Array<[string, string]> = [
        ["throttlingException", "rate_limited"],
        ["serviceUnavailableException", "overloaded"],
        ["validationException", "bad_request"],
        ["modelStreamErrorException", "stream_error"],
        ["constructor", "stream_error"],
      ];
      for (const [type, code] of cases) {
        const stream = concat(
          converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "partial" } }),
          exceptionFrame(type, { message: `slow down ${credentials.secretAccessKey}` }),
        );
        const failure = await collect(provider(stream).provider.stream(prompt)).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(ModelProviderError);
        expect((failure as ModelProviderError).code).toBe(code);
        expect((failure as ModelProviderError).message).toContain("[redacted]");
        expect((failure as ModelProviderError).message).not.toContain(credentials.secretAccessKey);
      }
    });

    it("turns an HTTP error into a typed error with the body's message, masked and capped", async () => {
      const body = JSON.stringify({ message: `The security token included in the request is invalid. ${credentials.secretAccessKey} ${"x".repeat(600_000)}` });
      const failure = await collect(provider(body, { status: 403 }).provider.stream(prompt)).catch((error: unknown) => error);
      const error = failure as ModelProviderError;
      expect(error).toBeInstanceOf(ModelProviderError);
      expect(error.code).toBe("auth");
      expect(error.status).toBe(403);
      expect(error.message).not.toContain(credentials.secretAccessKey);
      expect(error.message.length).toBeLessThan(700);
    });

    it("shows a short prefix of a body that is not JSON", async () => {
      const failure = await collect(provider("<html>bad gateway</html>", { status: 502 }).provider.stream(prompt)).catch((error: unknown) => error);
      expect((failure as ModelProviderError).code).toBe("server");
      expect((failure as ModelProviderError).message).toContain("bad gateway");
    });

    it("fails with stream_interrupted when the stream ends before messageStop", async () => {
      const failure = await collect(provider(converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "x" } })).provider.stream(prompt)).catch((error: unknown) => error);
      expect((failure as ModelProviderError).code).toBe("stream_interrupted");
    });

    it("fails with stream_error on a corrupted frame, and on a payload that is not a JSON object", async () => {
      const corrupted = message({ ":message-type": "event", ":event-type": "contentBlockDelta" }, {}, { messageCrc: true });
      for (const bytes of [corrupted, converseEvent("contentBlockDelta", "not json"), converseEvent("contentBlockDelta", "[1]"), converseEvent("contentBlockDelta", "null"), converseEvent("contentBlockDelta", Uint8Array.of(0xff, 0xfe))]) {
        const failure = await collect(provider(bytes).provider.stream(prompt)).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(ModelProviderError);
        expect((failure as ModelProviderError).code).toBe("stream_error");
      }
    });

    it("fails with stream_error when a tool call's input grows past the cap", async () => {
      const chunk = converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { toolUse: { input: "a".repeat(600_000) } } });
      const stream = concat(
        converseEvent("contentBlockStart", { contentBlockIndex: 0, start: { toolUse: { toolUseId: "t", name: "n" } } }),
        chunk,
        chunk,
        converseEvent("contentBlockStop", { contentBlockIndex: 0 }),
      );
      const failure = await collect(provider(stream, { chunkSize: 65_536 }).provider.stream(prompt)).catch((error: unknown) => error);
      expect((failure as ModelProviderError).code).toBe("stream_error");
      expect((failure as ModelProviderError).message).toContain("tool call input");
    });

    it("fails with stream_error when too many content blocks stay open", async () => {
      const opens = Array.from({ length: 70 }, (_, i) =>
        converseEvent("contentBlockStart", { contentBlockIndex: i, start: { toolUse: { toolUseId: `t${i}`, name: "n" } } }),
      );
      const failure = await collect(provider(concat(...opens)).provider.stream(prompt)).catch((error: unknown) => error);
      expect((failure as ModelProviderError).message).toContain("too many open content blocks");
    });

    it("masks a session token that crosses the 500-character cut, in HTTP errors and exception frames", async () => {
      const sessionToken = `tok${"Zq9".repeat(40)}`;
      const key = encodeBedrockCredentials({ ...credentials, sessionToken });
      const padded = `${"x".repeat(450)}${sessionToken}${"y".repeat(100)}`;
      const messages: string[] = [];
      for (const body of [JSON.stringify({ message: padded }), padded]) {
        const failure = await collect(provider(body, { status: 403, key }).provider.stream(prompt)).catch((error: unknown) => error);
        messages.push((failure as ModelProviderError).message);
      }
      const frame = concat(exceptionFrame("validationException", { message: padded }));
      const failure = await collect(provider(frame, { key }).provider.stream(prompt)).catch((error: unknown) => error);
      messages.push((failure as ModelProviderError).message);
      for (const text of messages) {
        expect(text).toContain("[redacted]");
        expect(text).not.toContain(sessionToken.slice(0, 10));
      }
    });

    it("masks a secret that crosses the cut of an exception's type", async () => {
      const sessionToken = `tok${"Zq9".repeat(40)}`;
      const key = encodeBedrockCredentials({ ...credentials, sessionToken });
      const frame = concat(exceptionFrame(`${"x".repeat(80)}${sessionToken}`, { message: "no" }));
      const failure = await collect(provider(frame, { key }).provider.stream(prompt)).catch((error: unknown) => error);
      expect((failure as ModelProviderError).message).toContain("[redacted]");
      expect((failure as ModelProviderError).message).not.toContain(sessionToken.slice(0, 10));
    });

    it("masks the session token and access key id when the response body breaks mid-stream", async () => {
      const sessionToken = `tok${"Zq9".repeat(40)}`;
      const key = encodeBedrockCredentials({ ...credentials, sessionToken });
      const breaking = (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new Error(`reset ${sessionToken} ${credentials.accessKeyId}`));
            },
          }),
          { status: 200 },
        )) as unknown as typeof fetch;
      const bedrock = createBedrockProvider({ apiKey: key, fetch: breaking, now });
      const failure = await collect(bedrock.stream(prompt)).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ModelProviderError);
      expect((failure as ModelProviderError).message).not.toContain(sessionToken);
      expect((failure as ModelProviderError).message).not.toContain(credentials.accessKeyId);
    });

    it("fails with stream_error when a tool call's id or name is not text", async () => {
      for (const start of [{ toolUseId: { evil: true }, name: "n" }, { toolUseId: "t", name: ["n"] }, { toolUseId: 7, name: "n" }]) {
        const stream = concat(converseEvent("contentBlockStart", { contentBlockIndex: 0, start: { toolUse: start } }));
        const failure = await collect(provider(stream).provider.stream(prompt)).catch((error: unknown) => error);
        expect((failure as ModelProviderError).code).toBe("stream_error");
        expect((failure as ModelProviderError).message).toContain("not text");
      }
    });

    it("fails with stream_error when a reasoning block's text or signature grows past the cap", async () => {
      for (const field of ["text", "signature"]) {
        const chunk = converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { [field]: "a".repeat(600_000) } } });
        const failure = await collect(provider(concat(chunk, chunk), { chunkSize: 65_536 }).provider.stream(prompt)).catch((error: unknown) => error);
        expect((failure as ModelProviderError).code).toBe("stream_error");
        expect((failure as ModelProviderError).message).toContain("reasoning block");
      }
    });

    it("throws the signal's reason when aborted before the call", async () => {
      const { fake, provider: bedrock } = provider(textStream);
      const controller = new AbortController();
      controller.abort(new Error("stop"));
      await expect(collect(bedrock.stream({ ...prompt, signal: controller.signal }))).rejects.toThrow("stop");
      expect(fake.calls).toHaveLength(0);
    });
  });

  describe("credentials", () => {
    it("rejects a secret that is not valid, without echoing it", () => {
      const bad = [
        "AKIA-not-json-secret-value",
        "[1]",
        JSON.stringify({ ...credentials, region: "evil.example.com/x" }),
        JSON.stringify({ ...credentials, region: "" }),
        JSON.stringify({ accessKeyId: credentials.accessKeyId, region: "us-east-1" }),
        JSON.stringify({ ...credentials, secretAccessKey: "has space" }),
        JSON.stringify({ ...credentials, sessionToken: 5 }),
      ];
      for (const secret of bad) {
        let failure: unknown;
        try {
          createBedrockProvider({ apiKey: secret });
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(ModelProviderError);
        expect((failure as ModelProviderError).code).toBe("auth");
        expect((failure as ModelProviderError).message).not.toContain("AKIA-not-json");
        expect((failure as ModelProviderError).message).not.toContain(credentials.secretAccessKey);
      }
    });

    it("puts the region last, so a masked key shows nothing of the secret", () => {
      expect(apiKey.endsWith('"region":"us-east-1"}')).toBe(true);
    });

    it("uses the region's endpoint unless a base URL is given", async () => {
      const fake = fakeFetch(textStream);
      const bedrock = createBedrockProvider({ apiKey: encodeBedrockCredentials({ ...credentials, region: "eu-west-1" }), fetch: fake.fetch, now, baseUrl: "https://proxy.example/" });
      await collect(bedrock.stream(prompt));
      expect(fake.calls[0]?.url).toBe("https://proxy.example/model/anthropic.claude-opus-5-5-v1%3A0/converse-stream");
      expect(fake.calls[0]?.headers.authorization).toContain("/eu-west-1/bedrock/aws4_request");
    });
  });
});
