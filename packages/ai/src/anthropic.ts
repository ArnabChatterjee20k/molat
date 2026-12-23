// Anthropic Messages API over plain fetch.
// Docs: https://platform.claude.com/docs/en/build-with-claude/streaming

import { cachedTokens } from "./cached-tokens.ts";
import { ModelProviderError } from "./errors.ts";
import type { Message, ModelEvent, ModelProvider, ModelRequest, ProviderOptions, StopReason } from "./model.ts";
import { partsOf } from "./model.ts";
import { errorField, errorText, guardAbort, parseJson, postForEvents, redact, type ServerSentEvent } from "./sse.ts";

export const anthropicDefaultModel = "claude-opus-5-5";
const apiVersion = "2026-10-21";
/** Anthropic requires max_tokens; this is sent when the request sets none. */
const anthropicDefaultOutputLimit = 8192;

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
  const defaultOutputLimit = options.defaultOutputLimit ?? anthropicDefaultOutputLimit;
  const name = "anthropic";

  return {
    name,
    defaultModel,
    defaultOutputLimit,
    async *stream(request) {
      const events = await postForEvents({
        provider: name,
        url: `${baseUrl}/v1/messages`,
        headers: { "x-api-key": apiKey, "anthropic-version": apiVersion },
        body: requestBody(request, defaultModel, defaultOutputLimit),
        apiKey,
        signal: request.signal,
        fetch: options.fetch,
      });
      yield* guardAbort(translate(events, apiKey), request.signal, name, apiKey);
    },
  };
}

function requestBody(request: ModelRequest, defaultModel: string, defaultOutputLimit: number): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model ?? defaultModel,
    max_tokens: request.maxOutputTokens ?? defaultOutputLimit,
    messages: request.messages.map(toAnthropicMessage),
    stream: true,
  };
  if (request.system) body.system = request.system;
  // temperature is not sent: API version 2026-10-21 answers any sampling parameter with a 400.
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
  const content = partsOf(message).flatMap((part): Array<Record<string, unknown>> => {
    switch (part.type) {
      case "text":
        return [{ type: "text", text: part.text }];
      case "reasoning": {
        // Only blocks Anthropic signed can go back; reasoning from other providers is dropped.
        const { signature, redactedData } = part.providerMetadata ?? {};
        if (typeof redactedData === "string") return [{ type: "redacted_thinking", data: redactedData }];
        if (typeof signature === "string") return [{ type: "thinking", thinking: part.text, signature }];
        return [];
      }
      case "tool_call":
        return [{ type: "tool_use", id: part.id, name: part.name, input: part.input ?? {} }];
      case "tool_result":
        return [
          {
            type: "tool_result",
            tool_use_id: part.toolCallId,
            content: part.output,
            ...(part.isError ? { is_error: true } : {}),
          },
        ];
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
  const thinkingBlocks = new Map<number, { text: string; signature: string }>();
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
        } else if (event.content_block?.type === "thinking") {
          thinkingBlocks.set(event.index, { text: event.content_block.thinking ?? "", signature: event.content_block.signature ?? "" });
        } else if (event.content_block?.type === "redacted_thinking") {
          // Arrives whole, with no deltas.
          yield { type: "reasoning", text: "", providerMetadata: { redactedData: event.content_block.data } };
        }
        break;
      case "content_block_delta":
        if (event.delta?.type === "text_delta" && event.delta.text) {
          yield { type: "text", text: event.delta.text };
        } else if (event.delta?.type === "input_json_delta") {
          const block = toolBlocks.get(event.index);
          if (block) block.json += event.delta.partial_json ?? "";
        } else if (event.delta?.type === "thinking_delta") {
          const block = thinkingBlocks.get(event.index);
          if (block) block.text += event.delta.thinking ?? "";
        } else if (event.delta?.type === "signature_delta") {
          const block = thinkingBlocks.get(event.index);
          if (block) block.signature += event.delta.signature ?? "";
        }
        break;
      case "content_block_stop": {
        const thinking = thinkingBlocks.get(event.index);
        if (thinking) {
          thinkingBlocks.delete(event.index);
          yield { type: "reasoning", text: thinking.text, providerMetadata: { signature: thinking.signature } };
          break;
        }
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
          message: errorText(`${errorField(event.error?.type, "error")}: ${errorField(event.error?.message, "unknown error")}`, (text) => redact(text, apiKey)),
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
    ...cachedTokens(usage.cache_read_input_tokens, usage.cache_creation_input_tokens),
  };
}
