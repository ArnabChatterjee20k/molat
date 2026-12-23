import { describe, expect, it } from "vitest";
import { createAnthropicProvider, createGeminiProvider, createOpenAICompatibleProvider, ModelProviderError, type ModelProvider } from "../src/index.ts";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { collect, fakeFetch } from "./fake-fetch.ts";

const apiKey = `key-${"Zq9".repeat(40)}`;
const adapters: [string, (fetch: typeof globalThis.fetch) => ModelProvider][] = [
  ["anthropic", (fetch) => createAnthropicProvider({ apiKey, fetch })],
  ["gemini", (fetch) => createGeminiProvider({ apiKey, fetch })],
  ["openai-compatible", (fetch) => createOpenAICompatibleProvider({ apiKey, fetch })],
];

async function failureOf(provider: ModelProvider): Promise<ModelProviderError> {
  const failure = await collect(provider.stream({ messages: [{ role: "user", content: "Hi" }] })).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ModelProviderError);
  return failure as ModelProviderError;
}
const errorEvent = (error: unknown): string => `event: error\ndata: ${JSON.stringify({ type: "error", error })}\n\n`;

describe.each(adapters)("errors from %s", (_name, create) => {
  it("reads only the start of a failed response's body, and lets the rest go", async () => {
    let sent = 0;
    let isCancelled = false;
    const chunk = new Uint8Array(1024).fill(120);
    // A body that never ends.
    const endless = async (): Promise<Response> =>
      new Response(new ReadableStream<Uint8Array>({ pull: (controller) => ((sent += chunk.length), controller.enqueue(chunk)), cancel: () => void (isCancelled = true) }), { status: 500 });
    const { ms, value } = await timeFastestAsync(async () => failureOf(create(endless as typeof fetch)));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(value.code).toBe("server");
    expect(value.message.length).toBeLessThan(600);
    expect(isCancelled).toBe(true);
    // Four runs (one warms up), each of 8 KiB and at most two more pieces already on their way.
    expect(sent).toBeLessThanOrEqual(4 * 10 * 1024);
  });

  it("cuts a long error in the stream, after masking a key that crosses the cut", async () => {
    const body = errorEvent({ type: "api_error", status: "INTERNAL", message: `${"x".repeat(430)}${apiKey}${"y".repeat(300_000)}` });
    const { message } = await failureOf(create(fakeFetch(body, { chunkSize: 65_536 }).fetch));
    expect(message.length).toBeLessThan(600);
    expect(message).toContain("[redacted]");
    expect(message).not.toContain(apiKey.slice(0, 10));
  });

  it("shows what is in an error object that has no text where one is expected", async () => {
    for (const error of [{ message: { reason: "model is gone", key: apiKey } }, { message: { deep: { reason: "model is gone" } }, type: { a: 1 }, status: [1] }]) {
      const { message } = await failureOf(create(fakeFetch(errorEvent(error)).fetch));
      expect(message).toContain("model is gone");
      expect(message).not.toContain("[object Object]");
      expect(message).not.toContain(apiKey);
    }
  });

  it("survives an error nested thousands of levels deep", async () => {
    const depth = 20_000;
    const body = `event: error\ndata: {"type":"error","error":{"message":${'{"a":'.repeat(depth)}1${"}".repeat(depth)}}}\n\n`;
    expect((await failureOf(create(fakeFetch(body, { chunkSize: 65_536 }).fetch))).code).toMatch(/stream_/);
  });
});

it("an OpenAI-compatible error with no message shows the whole error", async () => {
  const provider = createOpenAICompatibleProvider({ apiKey, fetch: fakeFetch(errorEvent({ code: 1234, kind: "upstream" })).fetch });
  expect((await failureOf(provider)).message).toContain('{"code":1234,"kind":"upstream"}');
  const text = createOpenAICompatibleProvider({ apiKey, fetch: fakeFetch(errorEvent("the server is busy")).fetch });
  expect((await failureOf(text)).message).toContain("the server is busy");
});
