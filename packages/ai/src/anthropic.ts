// Anthropic Messages API over plain fetch.
// Docs: https://platform.claude.com/docs/en/build-with-claude/streaming

import { ModelProviderError } from "./errors.ts";
import type { Message, ModelEvent, ModelProvider, ModelRequest, ProviderOptions, StopReason } from "./model.ts";
import { partsOf } from "./model.ts";
import { guardAbort, parseJson, postForEvents, redact, type ServerSentEvent } from "./sse.ts";

export const anthropicDefaultModel = "claude-opus-5-5";
const apiVersion = "2026-10-21";
const defaultMaxOutputTokens = 8192;

const stopReasons: Record<string, StopReason> = {
  end_turn: "end",
  max_tokens: "max_tokens",
  model_context_window_exceeded: "max_tokens",
  stop_sequence: "stop_sequence",
  tool_use: "tool_calls",
  refusal: "refusal",
};

export function createAnthropicProvider(options: ProviderOptions): ModelProvider {
  const { apiKey } = options;
  const baseUrl = (options.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  const defaultModel = options.defaultModel ?? anthropicDefaultModel;
  const name = "anthropic";

  return {
    name,
    defaultModel,
    async *stream(request) {
      const events = await postForEvents({
        provider: name,
        url: `${baseUrl}/v1/messages`,
        headers: { "x-api-key": apiKey, "anthropic-version": apiVersion },
        body: requestBody(request, defaultModel),
        apiKey,
        signal: request.signal,
        fetch: options.fetch,
      });
      yield* guardAbort(translate(events, apiKey), request.signal, name, apiKey);
    },
  };
}

function requestBody(request: ModelRequest, defaultModel: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model ?? defaultModel,
    max_tokens: request.maxOutputTokens ?? defaultMaxOutputTokens,
    messages: request.messages.map(toAnthropicMessage),
    stream: true,
  };
  if (request.system) body.system = request.system;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.tools?.length) {
    body.tools = request.tools.map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      input_schema: tool.inputSchema,
    }));
  }
  return body;
}

function toAnthropicMessage(message: Message): Record<string, unknown> {
  const content = partsOf(message).map((part) => {
    switch (part.type) {
      case "text":
        return { type: "text", text: part.text };
      case "tool_call":
        return { type: "tool_use", id: part.id, name: part.name, input: part.input ?? {} };
      case "tool_result":
        return {
          type: "tool_result",
          tool_use_id: part.toolCallId,
          content: part.output,
          ...(part.isError ? { is_error: true } : {}),
        };
    }
  });
  return { role: message.role, content };
}

type AnthropicUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
};

async function* translate(events: AsyncIterable<ServerSentEvent>, apiKey: string): AsyncGenerator<ModelEvent> {
  const name = "anthropic";
  const toolBlocks = new Map<number, { id: string; name: string; json: string }>();
  let usage: AnthropicUsage = {};
  let stopReason: string | undefined;

  for await (const { data } of events) {
    const event = parseJson(data, name) as Record<string, any>;
    switch (event.type) {
      case "message_start":
        usage = { ...usage, ...definedUsage(event.message?.usage) };
        yield usageEvent(usage);
        break;
      case "content_block_start":
        if (event.content_block?.type === "tool_use") {
          toolBlocks.set(event.index, { id: event.content_block.id, name: event.content_block.name, json: "" });
        }
        break;
      case "content_block_delta":
        if (event.delta?.type === "text_delta" && event.delta.text) {
          yield { type: "text", text: event.delta.text };
        } else if (event.delta?.type === "input_json_delta") {
          const block = toolBlocks.get(event.index);
          if (block) block.json += event.delta.partial_json ?? "";
        }
        break;
      case "content_block_stop": {
        const block = toolBlocks.get(event.index);
        if (block) {
          toolBlocks.delete(event.index);
          yield { type: "tool_call", id: block.id, name: block.name, input: block.json ? parseJson(block.json, name) : {} };
        }
        break;
      }
      case "message_delta":
        // Usage here is cumulative for the whole message.
        usage = { ...usage, ...definedUsage(event.usage) };
        if (event.delta?.stop_reason) stopReason = event.delta.stop_reason;
        yield usageEvent(usage);
        break;
      case "message_stop":
        yield { type: "stop", reason: stopReasons[stopReason ?? ""] ?? "other", ...(stopReason ? { providerReason: stopReason } : {}) };
        return;
      case "error":
        throw new ModelProviderError({
          code: event.error?.type === "overloaded_error" ? "overloaded" : "stream_error",
          provider: name,
          message: redact(`${event.error?.type ?? "error"}: ${event.error?.message ?? "unknown error"}`, apiKey),
        });
      default:
        // ping and event types added later are ignored, as the docs ask.
        break;
    }
  }
  throw new ModelProviderError({ code: "stream_interrupted", provider: name, message: "stream ended before message_stop" });
}

function definedUsage(raw: AnthropicUsage | undefined): AnthropicUsage {
  const result: AnthropicUsage = {};
  if (!raw) return result;
  for (const key of ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"] as const) {
    if (typeof raw[key] === "number") result[key] = raw[key];
  }
  return result;
}

function usageEvent(usage: AnthropicUsage): ModelEvent {
  return {
    type: "usage",
    // Cache writes and reads are input tokens too; budgets count them.
    inputTokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
    outputTokens: usage.output_tokens ?? 0,
  };
}
