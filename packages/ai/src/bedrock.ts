// Amazon Bedrock Runtime `ConverseStream` over plain fetch, signed with AWS SigV4.
// Docs: https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html
//
// The workspace's key is a JSON secret (see `encodeBedrockCredentials`), not a single API key.

import { cachedTokens } from "./cached-tokens.ts";
import { codeForStatus, ModelProviderError, type ModelProviderErrorCode } from "./errors.ts";
import { readEventStream, type EventStreamMessage } from "./event-stream.ts";
import type { Message, ModelEvent, ModelProvider, ModelRequest, ProviderOptions, StopReason } from "./model.ts";
import { partsOf } from "./model.ts";
import { signRequest } from "./sigv4.ts";
import { guardAbort, maxErrorTextChars, parseJson, redact } from "./sse.ts";

export const bedrockDefaultModel = "anthropic.claude-opus-5-5-v1:0";
/** Sent as the budget's output limit when the request sets none. */
const bedrockDefaultOutputLimit = 8192;
const name = "bedrock";
/** The most error-body text read from a failed response. */
const maxErrorBodyBytes = 8 * 1024;
/** The most text one streamed block (tool input, reasoning text or signature) may collect. */
const maxBlockChars = 1024 * 1024;
/** The most content blocks open at once. Models open one or two. */
const maxOpenBlocks = 64;

export type BedrockCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
};

export type BedrockOptions = Omit<ProviderOptions, "apiKey"> & {
  /** The credentials JSON made by `encodeBedrockCredentials`. Held like any other key. */
  apiKey: string;
  /** Defaults to `https://bedrock-runtime.<region>.amazonaws.com`. */
  baseUrl?: string;
  /** For tests: the clock the signature's timestamp is read from. */
  now?: () => Date;
};

/**
 * Packs AWS credentials into the single string the key store holds. The region comes last, so the
 * last characters the key store shows when it masks the secret are not part of a key.
 */
export function encodeBedrockCredentials(credentials: BedrockCredentials): string {
  const { accessKeyId, secretAccessKey, sessionToken, region } = credentials;
  return JSON.stringify({ accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}), region });
}

function parseCredentials(secret: string): BedrockCredentials {
  const invalid = (why: string) =>
    new ModelProviderError({
      code: "auth",
      provider: name,
      message: `the stored credentials are not valid: ${why}`,
      fix: "Store a JSON secret with accessKeyId, secretAccessKey, region and optionally sessionToken (see encodeBedrockCredentials).",
    });
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    throw invalid("not JSON");
  }
  if (typeof parsed !== "object" || parsed === null) throw invalid("not an object");
  const record = parsed as Record<string, unknown>;
  const field = (key: string, pattern: RegExp): string => {
    const value = record[key];
    if (typeof value !== "string" || !pattern.test(value)) throw invalid(`${key} is missing or malformed`);
    return value;
  };
  // Printable ASCII only: the values go into headers, and the region into the host name.
  const printable = /^[\x21-\x7e]{1,4096}$/;
  const sessionToken = record.sessionToken;
  if (sessionToken !== undefined && (typeof sessionToken !== "string" || !printable.test(sessionToken))) {
    throw invalid("sessionToken is malformed");
  }
  return {
    accessKeyId: field("accessKeyId", printable),
    secretAccessKey: field("secretAccessKey", printable),
    ...(sessionToken !== undefined ? { sessionToken } : {}),
    region: field("region", /^[a-z0-9-]{2,32}$/),
  };
}

export function createBedrockProvider(options: BedrockOptions): ModelProvider {
  const credentials = parseCredentials(options.apiKey);
  const secrets = [credentials.secretAccessKey, credentials.accessKeyId, credentials.sessionToken, options.apiKey];
  const scrub = (text: string) => redact(text, secrets);
  const baseUrl = (options.baseUrl ?? `https://bedrock-runtime.${credentials.region}.amazonaws.com`).replace(/\/+$/, "");
  const defaultModel = options.defaultModel ?? bedrockDefaultModel;
  const defaultOutputLimit = options.defaultOutputLimit ?? bedrockDefaultOutputLimit;
  const now = options.now ?? (() => new Date());

  return {
    name,
    defaultModel,
    defaultOutputLimit,
    async *stream(request) {
      const model = request.model ?? defaultModel;
      const body = JSON.stringify(requestBody(request));
      const url = `${baseUrl}/model/${encodeURIComponent(model)}/converse-stream`;
      const headers = await signRequest({
        method: "POST",
        url,
        headers: { "content-type": "application/json", accept: "application/vnd.amazon.eventstream" },
        body,
        region: credentials.region,
        service: "bedrock",
        credentials,
        now: now(),
      });
      const stream = await post({ url, headers, body, signal: request.signal, fetch: options.fetch, scrub });
      yield* guardAbort(translate(readEventStream(stream, name), scrub), request.signal, name, secrets);
    },
  };
}

async function post(options: {
  url: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal | undefined;
  fetch: typeof fetch | undefined;
  scrub: (text: string) => string;
}): Promise<ReadableStream<Uint8Array>> {
  const doFetch = options.fetch ?? globalThis.fetch;
  options.signal?.throwIfAborted();
  let response: Response;
  try {
    response = await doFetch(options.url, { method: "POST", headers: options.headers, body: options.body, signal: options.signal ?? null });
  } catch (error) {
    options.signal?.throwIfAborted();
    throw new ModelProviderError({
      code: "stream_interrupted",
      provider: name,
      message: options.scrub(`request failed: ${error instanceof Error ? error.message : String(error)}`),
    });
  }
  if (!response.ok) {
    const text = await readCapped(response, maxErrorBodyBytes);
    throw new ModelProviderError({
      code: codeForStatus(response.status),
      provider: name,
      status: response.status,
      message: `HTTP ${response.status}: ${options.scrub(errorMessage(text)).slice(0, maxErrorTextChars)}`,
    });
  }
  if (!response.body) throw new ModelProviderError({ code: "stream_interrupted", provider: name, message: "empty response body" });
  return response.body;
}

/** Reads at most `limit` bytes of a body as text and cancels the rest. */
async function readCapped(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value.subarray(0, limit - size));
      size += chunks.at(-1)!.length;
    }
  } catch {
    // Use what arrived.
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}

/** Bedrock errors are `{"message": "..."}`; anything else is shown as it is. Not cut: mask first, then cut. */
function errorMessage(text: string): string {
  try {
    const message = (JSON.parse(text) as { message?: unknown } | null)?.message;
    if (typeof message === "string") return message;
  } catch {
    // Not JSON.
  }
  return text || "no error body";
}

function requestBody(request: ModelRequest): Record<string, unknown> {
  const body: Record<string, unknown> = { messages: request.messages.map(toBedrockMessage) };
  if (request.system) body.system = [{ text: request.system }];
  const inferenceConfig: Record<string, unknown> = {};
  if (request.maxOutputTokens !== undefined) inferenceConfig.maxTokens = request.maxOutputTokens;
  if (request.temperature !== undefined) inferenceConfig.temperature = request.temperature;
  if (Object.keys(inferenceConfig).length) body.inferenceConfig = inferenceConfig;
  if (request.tools?.length) {
    body.toolConfig = {
      tools: request.tools.map((tool) => ({
        toolSpec: {
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          inputSchema: { json: tool.inputSchema },
        },
      })),
    };
  }
  return body;
}

function toBedrockMessage(message: Message): Record<string, unknown> {
  const content = partsOf(message).flatMap((part): Array<Record<string, unknown>> => {
    switch (part.type) {
      case "text":
        return [{ text: part.text }];
      case "reasoning": {
        // Only blocks the model signed can go back; reasoning from other providers is dropped.
        const { signature, redactedData } = part.providerMetadata ?? {};
        if (typeof redactedData === "string") return [{ reasoningContent: { redactedContent: redactedData } }];
        if (typeof signature === "string") return [{ reasoningContent: { reasoningText: { text: part.text, signature } } }];
        return [];
      }
      case "tool_call":
        return [{ toolUse: { toolUseId: part.id, name: part.name, input: part.input ?? {} } }];
      case "tool_result":
        return [
          {
            toolResult: {
              toolUseId: part.toolCallId,
              content: [{ text: part.output }],
              status: part.isError ? "error" : "success",
            },
          },
        ];
    }
  });
  return { role: message.role, content };
}

// Maps, not objects: both keys come from the stream, and "constructor" must not resolve to a built-in.
const stopReasons = new Map<string, StopReason>([
  ["end_turn", "end"],
  ["max_tokens", "max_tokens"],
  ["model_context_window_exceeded", "max_tokens"],
  ["stop_sequence", "stop_sequence"],
  ["tool_use", "tool_calls"],
  ["guardrail_intervened", "content_filter"],
  ["content_filtered", "content_filter"],
]);

const exceptionCodes = new Map<string, ModelProviderErrorCode>([
  ["throttlingException", "rate_limited"],
  ["serviceUnavailableException", "overloaded"],
  ["validationException", "bad_request"],
  ["accessDeniedException", "auth"],
]);

type Block = { kind: "tool"; id: string; name: string; json: string } | { kind: "reasoning"; text: string; signature: string };

async function* translate(messages: AsyncIterable<EventStreamMessage>, scrub: (text: string) => string): AsyncGenerator<ModelEvent> {
  const blocks = new Map<number, Block>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let stopReason: string | undefined;
  let stopped = false;

  for await (const message of messages) {
    const messageType = message.headers.get(":message-type");
    let payload: Record<string, any>;
    try {
      payload = parseJson(decoder.decode(message.payload), name) as Record<string, any>;
    } catch (error) {
      if (error instanceof ModelProviderError) throw error;
      throw new ModelProviderError({ code: "stream_error", provider: name, message: "event payload is not valid UTF-8" });
    }
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new ModelProviderError({ code: "stream_error", provider: name, message: "event payload is not an object" });
    }

    if (messageType === "exception" || messageType === "error") {
      const kind = (message.headers.get(":exception-type") ?? message.headers.get(":error-code") ?? "error").slice(0, 100);
      const detail = typeof payload.message === "string" ? scrub(payload.message).slice(0, maxErrorTextChars) : "unknown error";
      throw new ModelProviderError({
        code: exceptionCodes.get(kind) ?? "stream_error",
        provider: name,
        message: `${scrub(kind)}: ${detail}`,
      });
    }
    if (messageType !== "event") continue;

    const index = typeof payload.contentBlockIndex === "number" ? payload.contentBlockIndex : -1;
    switch (message.headers.get(":event-type")) {
      case "contentBlockStart": {
        const tool = payload.start?.toolUse;
        if (tool) {
          if (typeof tool.toolUseId !== "string" || typeof tool.name !== "string") {
            throw new ModelProviderError({ code: "stream_error", provider: name, message: "tool call id or name is not text" });
          }
          openBlock(blocks, index, { kind: "tool", id: tool.toolUseId, name: tool.name, json: "" });
        }
        break;
      }
      case "contentBlockDelta": {
        const delta = payload.delta ?? {};
        if (typeof delta.text === "string" && delta.text) yield { type: "text", text: delta.text };
        if (typeof delta.toolUse?.input === "string") {
          const block = blocks.get(index);
          if (block?.kind === "tool") {
            block.json += delta.toolUse.input;
            if (block.json.length > maxBlockChars) {
              throw new ModelProviderError({ code: "stream_error", provider: name, message: "tool call input is larger than the allowed size" });
            }
          }
        }
        const reasoning = delta.reasoningContent;
        if (reasoning) {
          if (typeof reasoning.redactedContent === "string") {
            // Arrives whole, with no deltas.
            yield { type: "reasoning", text: "", providerMetadata: { redactedData: reasoning.redactedContent } };
          } else {
            let block = blocks.get(index);
            if (!block) {
              block = { kind: "reasoning", text: "", signature: "" };
              openBlock(blocks, index, block);
            }
            if (block.kind === "reasoning") {
              if (typeof reasoning.text === "string") block.text += reasoning.text;
              if (typeof reasoning.signature === "string") block.signature += reasoning.signature;
              if (block.text.length > maxBlockChars || block.signature.length > maxBlockChars) {
                throw new ModelProviderError({ code: "stream_error", provider: name, message: "reasoning block is larger than the allowed size" });
              }
            }
          }
        }
        break;
      }
      case "contentBlockStop": {
        const block = blocks.get(index);
        if (!block) break;
        blocks.delete(index);
        if (block.kind === "reasoning") {
          yield { type: "reasoning", text: block.text, providerMetadata: { signature: block.signature } };
        } else {
          yield { type: "tool_call", id: block.id, name: block.name, input: block.json ? parseJson(block.json, name) : {} };
        }
        break;
      }
      case "messageStop":
        stopped = true;
        if (typeof payload.stopReason === "string") stopReason = payload.stopReason;
        break;
      case "metadata": {
        // The usage comes after messageStop, so the stop event waits for the end of the stream.
        const usage = payload.usage;
        if (usage) {
          yield {
            type: "usage",
            // Cache writes and reads are input tokens too; budgets count them.
            inputTokens: count(usage.inputTokens) + count(usage.cacheReadInputTokens) + count(usage.cacheWriteInputTokens),
            outputTokens: count(usage.outputTokens),
            ...cachedTokens(usage.cacheReadInputTokens, usage.cacheWriteInputTokens),
          };
        }
        break;
      }
      default:
        // messageStart and event types added later are ignored.
        break;
    }
  }
  if (!stopped) throw new ModelProviderError({ code: "stream_interrupted", provider: name, message: "stream ended before messageStop" });
  yield { type: "stop", reason: stopReasons.get(stopReason ?? "") ?? "other", ...(stopReason ? { providerReason: stopReason } : {}) };
}

function openBlock(blocks: Map<number, Block>, index: number, block: Block): void {
  if (!blocks.has(index) && blocks.size >= maxOpenBlocks) {
    throw new ModelProviderError({ code: "stream_error", provider: name, message: "too many open content blocks" });
  }
  blocks.set(index, block);
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}
