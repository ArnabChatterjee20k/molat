// OpenAI Chat Completions over plain fetch. Any server that speaks the same protocol works through
// `baseUrl`: OpenAI, Azure OpenAI, Mistral, Groq, Ollama, vLLM.
// Docs: https://developers.openai.com/api/reference/resources/chat

import { cachedTokens } from "./cached-tokens.ts";
import { ModelProviderError } from "./errors.ts";
import type { Message, ModelEvent, ModelProvider, ModelRequest, ProviderOptions, StopReason } from "./model.ts";
import { partsOf } from "./model.ts";
import { errorField, errorText, guardAbort, parseJson, postForEvents, redact, type ServerSentEvent } from "./sse.ts";

export const openAIDefaultModel = "gpt-6.3-astra";
/** gpt-6.3-astra's documented maximum, which is also what a request without a limit may use. */
const openAIDefaultOutputLimit = 128_000;

/** For servers other than OpenAI, set `defaultOutputLimit` to the default model's maximum output. */
export type OpenAICompatibleOptions = Omit<ProviderOptions, "apiKey"> & {
  /** Optional: local servers such as Ollama and vLLM usually run without one. */
  apiKey?: string;
  /** Shown in errors and usage records. Defaults to "openai". */
  name?: string;
  /** `authorization` sends `Bearer <key>` (OpenAI and most servers); `api-key` is for Azure OpenAI. */
  authHeader?: "authorization" | "api-key";
  /** Extra query parameters, such as Azure's `api-version`. */
  query?: Record<string, string>;
  /** OpenAI deprecated `max_tokens` for `max_completion_tokens`; some compatible servers accept only `max_tokens`. */
  maxTokensField?: "max_completion_tokens" | "max_tokens";
  /** Ask for the final usage chunk (`stream_options.include_usage`). Turn off for servers that reject it. */
  includeUsage?: boolean;
};

const stopReasons: Record<string, StopReason> = {
  stop: "end",
  length: "max_tokens",
  tool_calls: "tool_calls",
  function_call: "tool_calls",
  content_filter: "content_filter",
};

export function createOpenAICompatibleProvider(options: OpenAICompatibleOptions): ModelProvider {
  const { apiKey } = options;
  const name = options.name ?? "openai";
  const baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const defaultModel = options.defaultModel ?? openAIDefaultModel;
  const defaultOutputLimit = options.defaultOutputLimit ?? openAIDefaultOutputLimit;
  const query = options.query && Object.keys(options.query).length ? `?${new URLSearchParams(options.query)}` : "";
  const headers: Record<string, string> = {};
  if (apiKey) {
    if (options.authHeader === "api-key") headers["api-key"] = apiKey;
    else headers.authorization = `Bearer ${apiKey}`;
  }

  return {
    name,
    defaultModel,
    defaultOutputLimit,
    async *stream(request) {
      const events = await postForEvents({
        provider: name,
        url: `${baseUrl}/chat/completions${query}`,
        headers,
        body: requestBody(request, defaultModel, options),
        apiKey,
        signal: request.signal,
        fetch: options.fetch,
      });
      yield* guardAbort(translate(events, name, apiKey), request.signal, name, apiKey);
    },
  };
}

function requestBody(request: ModelRequest, defaultModel: string, options: OpenAICompatibleOptions): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  if (request.system) messages.push({ role: "system", content: request.system });
  for (const message of request.messages) messages.push(...toOpenAIMessages(message));

  const body: Record<string, unknown> = { model: request.model ?? defaultModel, messages, stream: true };
  if (options.includeUsage !== false) body.stream_options = { include_usage: true };
  if (request.maxOutputTokens !== undefined) body[options.maxTokensField ?? "max_completion_tokens"] = request.maxOutputTokens;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.tools?.length) {
    body.tools = request.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        parameters: tool.inputSchema,
      },
    }));
  }
  return body;
}

/** Tool results become separate `tool` messages; text and tool calls stay on the user or assistant message. */
function toOpenAIMessages(message: Message): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  const text: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];
  for (const part of partsOf(message)) {
    switch (part.type) {
      case "text":
        text.push(part.text);
        break;
      case "tool_call":
        toolCalls.push({
          id: part.id,
          type: "function",
          function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) },
        });
        break;
      case "tool_result":
        result.push({ role: "tool", tool_call_id: part.toolCallId, content: part.output });
        break;
      case "reasoning":
        // Chat Completions has no field for earlier reasoning.
        break;
    }
  }
  if (text.length || toolCalls.length) {
    const own: Record<string, unknown> = { role: message.role, content: text.length ? text.join("") : null };
    if (toolCalls.length) own.tool_calls = toolCalls;
    // Tool results answer the previous assistant turn, so they go first.
    result.push(own);
  }
  return result;
}

async function* translate(events: AsyncIterable<ServerSentEvent>, name: string, apiKey: string | undefined): AsyncGenerator<ModelEvent> {
  const toolCalls = new Map<number, { id: string; name: string; json: string }>();
  let finishReason: string | undefined;

  function* flushToolCalls(): Generator<ModelEvent> {
    const ordered = [...toolCalls.entries()].sort(([a], [b]) => a - b);
    toolCalls.clear();
    for (const [, call] of ordered) {
      yield { type: "tool_call", id: call.id, name: call.name, input: call.json ? parseJson(call.json, name) : {} };
    }
  }

  for await (const { data } of events) {
    if (data === "[DONE]") break;
    const chunk = parseJson(data, name) as Record<string, any>;
    if (chunk.error) {
      throw new ModelProviderError({
        code: "stream_error",
        provider: name,
        message: errorText(errorField(chunk.error.message, errorField(chunk.error, "unknown error")), (text) => redact(text, apiKey)),
      });
    }
    for (const choice of chunk.choices ?? []) {
      // We send n=1, so only choice 0 exists.
      if ((choice.index ?? 0) !== 0) continue;
      const delta = choice.delta ?? {};
      if (typeof delta.content === "string" && delta.content) yield { type: "text", text: delta.content };
      for (const fragment of delta.tool_calls ?? []) {
        const index: number = fragment.index ?? 0;
        let call = toolCalls.get(index);
        if (!call) {
          call = { id: "", name: "", json: "" };
          toolCalls.set(index, call);
        }
        if (fragment.id) call.id = fragment.id;
        if (fragment.function?.name) call.name += fragment.function.name;
        if (fragment.function?.arguments) call.json += fragment.function.arguments;
      }
      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
        yield* flushToolCalls();
      }
    }
    if (chunk.usage) {
      yield {
        type: "usage",
        inputTokens: chunk.usage.prompt_tokens ?? 0,
        outputTokens: chunk.usage.completion_tokens ?? 0,
        // Already part of prompt_tokens. The API reports no cache writes.
        ...cachedTokens(chunk.usage.prompt_tokens_details?.cached_tokens),
      };
    }
  }
  if (!finishReason) {
    throw new ModelProviderError({ code: "stream_interrupted", provider: name, message: "stream ended before a finish_reason" });
  }
  yield { type: "stop", reason: stopReasons[finishReason] ?? "other", providerReason: finishReason };
}
