import { describe, expect, it } from "vitest";
import { createAnthropicProvider, createBedrockProvider, createGeminiProvider, createOpenAICompatibleProvider, encodeBedrockCredentials, ModelProviderError, type ModelProvider } from "../src/index.ts";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { bodyOf, exceptionFrame } from "./event-frames.ts";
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

describe("a failed response's body that ends inside a secret", () => {
  // Long, so that masking whole ones brings the split one inside the 500 characters a message keeps.
  const long = (start: string, length: number): string => {
    let text = start;
    for (let i = 0; text.length < length; i++) text += ((i * 7919 + 13) % 1296).toString(36);
    return text.slice(0, length);
  };
  const key = long("sk-", 200);
  const aws = { accessKeyId: long("AKIA", 180), secretAccessKey: long("wJal/", 200), sessionToken: long("IQoJ", 240), region: "us-east-1" };
  const bedrock = (fetch: typeof globalThis.fetch): ModelProvider => createBedrockProvider({ apiKey: encodeBedrockCredentials(aws), fetch });
  const secrets: [string, string, (fetch: typeof globalThis.fetch) => ModelProvider][] = [
    ["anthropic", key, (fetch) => createAnthropicProvider({ apiKey: key, fetch })],
    ["gemini", key, (fetch) => createGeminiProvider({ apiKey: key, fetch })],
    ["openai-compatible", key, (fetch) => createOpenAICompatibleProvider({ apiKey: key, fetch })],
    ["bedrock's access key id", aws.accessKeyId, bedrock],
    ["bedrock's secret access key", aws.secretAccessKey, bedrock],
    ["bedrock's session token", aws.sessionToken, bedrock],
  ];
  /** Answers 401 with a body that sends `text` and then breaks off, or ends when it `isWhole`. */
  const answer = (text: string, isWhole = false): typeof fetch => {
    const pieces = [new TextEncoder().encode(text)];
    const pull = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
      const piece = pieces.shift();
      if (piece) controller.enqueue(piece);
      else if (isWhole) controller.close();
      else controller.error(new TypeError("terminated"));
    };
    return (async () => new Response(new ReadableStream<Uint8Array>({ pull }), { status: 401 })) as typeof fetch;
  };

  it.each(secrets)("shows no part of it when the body breaks off after any of its characters: %s", async (_name, secret, create) => {
    for (const start of ["Incorrect key: ", '{"error":{"message":"Incorrect key: ']) {
      for (let length = 1; length <= secret.length; length++) {
        const { message } = await failureOf(create(answer(start + secret.slice(0, length))));
        expect(message.slice(message.indexOf("HTTP")), `${length} characters`).toBe(`HTTP 401: ${start}${length === secret.length ? "[redacted]" : ""}`);
      }
    }
  });

  it.each(secrets)("shows no part of it when the size limit splits it anywhere: %s", async (_name, secret, create) => {
    for (let shift = 0; shift < secret.length; shift++) {
      const { message } = await failureOf(create(answer("#".repeat(shift) + secret.repeat(60), true)));
      expect(message.slice(message.indexOf("HTTP")), `moved by ${shift}`).toMatch(/^HTTP 401: #*(\[redacted\])+(\[[redact]*)?$/);
    }
  });

  it("keeps the last word of a whole body, though a key starts the same way", async () => {
    const { message } = await failureOf(createAnthropicProvider({ apiKey: key, fetch: answer("Not allowed: s", true) }));
    expect(message).toContain("Not allowed: s");
  });
});

it("Bedrock cuts the text of a failed connection too, and shows an exception whose message is an object", async () => {
  const apiKey = encodeBedrockCredentials({ accessKeyId: "AKIAEXAMPLE", secretAccessKey: "wJalrExampleSecret", region: "us-east-1" });
  const refused = (async () => Promise.reject(new TypeError(`${"x".repeat(470)}wJalrExampleSecret${"y".repeat(5000)}`))) as typeof fetch;
  const { message } = await failureOf(createBedrockProvider({ apiKey, fetch: refused }));
  expect(message.length).toBeLessThan(600);
  expect(message).not.toContain("wJal");
  const exception = exceptionFrame("validationException", { message: { reason: "model is gone" } });
  const failed = (async () => new Response(bodyOf(exception, 64), { status: 200 })) as typeof fetch;
  expect((await failureOf(createBedrockProvider({ apiKey, fetch: failed }))).message).toContain('{"reason":"model is gone"}');
});

it("a message is not cut in the middle of an emoji", async () => {
  const provider = createAnthropicProvider({ apiKey, fetch: (async () => new Response(`${"x".repeat(499)}${"😀".repeat(9)}`, { status: 500 })) as typeof fetch });
  expect((await failureOf(provider)).message).toMatch(/x$/);
});
