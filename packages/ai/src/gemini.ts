// Google Gemini `streamGenerateContent` (alt=sse) over plain fetch.
// Docs: https://aistudio.google.com/api-reference/generate-content

import { cachedTokens } from "./cached-tokens.ts";
import { ModelProviderError } from "./errors.ts";
import type { Message, ModelEvent, ModelProvider, ModelRequest, ProviderOptions, StopReason } from "./model.ts";
import { partsOf } from "./model.ts";
import { errorField, errorText, guardAbort, parseJson, postForEvents, redact, type ServerSentEvent } from "./sse.ts";

export const geminiDefaultModel = "gemini-3.8-flash";
/** gemini-3.8-flash's documented output token limit, thinking included. */
const geminiDefaultOutputLimit = 65_536;

const filteredReasons = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
]);

function stopReasonFor(finishReason: string, madeToolCalls: boolean): StopReason {
  if (finishReason === "STOP") return madeToolCalls ? "tool_calls" : "end";
  if (finishReason === "MAX_TOKENS") return "max_tokens";
  if (filteredReasons.has(finishReason)) return "content_filter";
  return "other";
}

export function createGeminiProvider(options: ProviderOptions): ModelProvider {
  const { apiKey } = options;
  const name = "gemini";
  const baseUrl = (options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
  const defaultModel = options.defaultModel ?? geminiDefaultModel;
  const defaultOutputLimit = options.defaultOutputLimit ?? geminiDefaultOutputLimit;

  return {
    name,
    defaultModel,
    defaultOutputLimit,
    async *stream(request) {
      const model = request.model ?? defaultModel;
      const events = await postForEvents({
        provider: name,
        url: `${baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
        headers: { "x-goog-api-key": apiKey },
        body: requestBody(request),
        apiKey,
        signal: request.signal,
        fetch: options.fetch,
      });
      yield* guardAbort(translate(events, apiKey), request.signal, name, apiKey);
    },
  };
}

function requestBody(request: ModelRequest): Record<string, unknown> {
  const body: Record<string, unknown> = { contents: request.messages.map(toGeminiContent) };
  if (request.system) body.systemInstruction = { parts: [{ text: request.system }] };
  const generationConfig: Record<string, unknown> = {};
  if (request.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = request.maxOutputTokens;
  if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
  if (request.tools?.length) {
    body.tools = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          // Plain JSON Schema; `parameters` would take only the OpenAPI subset.
          parametersJsonSchema: tool.inputSchema,
        })),
      },
    ];
  }
  return body;
}

function toGeminiContent(message: Message): Record<string, unknown> {
  const parts = partsOf(message).flatMap((part): Array<Record<string, unknown>> => {
    switch (part.type) {
      case "text":
        return [{ text: part.text }];
      case "reasoning":
        // Gemini carries its reasoning as thoughtSignature on the function call instead.
        return [];
      case "tool_call": {
        const signature = part.providerMetadata?.thoughtSignature;
        return [
          {
            functionCall: { id: part.id, name: part.name, args: part.input ?? {} },
            ...(typeof signature === "string" ? { thoughtSignature: signature } : {}),
          },
        ];
      }
      case "tool_result":
        return [
          {
            functionResponse: {
              id: part.toolCallId,
              name: part.toolName,
              response: part.isError ? { error: part.output } : { output: part.output },
            },
          },
        ];
    }
  });
  return { role: message.role === "assistant" ? "model" : "user", parts };
}

async function* translate(events: AsyncIterable<ServerSentEvent>, apiKey: string): AsyncGenerator<ModelEvent> {
  const name = "gemini";
  let finishReason: string | undefined;
  let toolCallCount = 0;

  for await (const { data } of events) {
    const chunk = parseJson(data, name) as Record<string, any>;
    if (chunk.error) {
      throw new ModelProviderError({
        code: "stream_error",
        provider: name,
        message: errorText(`${errorField(chunk.error.status, "error")}: ${errorField(chunk.error.message, "unknown error")}`, (text) => redact(text, apiKey)),
      });
    }
    const candidate = chunk.candidates?.[0];
    for (const part of candidate?.content?.parts ?? []) {
      if (part.thought) continue;
      if (typeof part.text === "string" && part.text) yield { type: "text", text: part.text };
      if (part.functionCall) {
        toolCallCount++;
        yield {
          type: "tool_call",
          // Older models omit the id; results are matched by name then, so any unique id works.
          id: part.functionCall.id ?? `call_${toolCallCount}`,
          name: part.functionCall.name,
          input: part.functionCall.args ?? {},
          ...(part.thoughtSignature ? { providerMetadata: { thoughtSignature: part.thoughtSignature } } : {}),
        };
      }
    }
    if (chunk.usageMetadata) {
      const usage = chunk.usageMetadata;
      yield {
        type: "usage",
        inputTokens: usage.promptTokenCount ?? 0,
        outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
        // Already part of promptTokenCount. Gemini reports no cache writes.
        ...cachedTokens(usage.cachedContentTokenCount),
      };
    }
    if (candidate?.finishReason) finishReason = candidate.finishReason;
    else if (!chunk.candidates?.length && chunk.promptFeedback?.blockReason) {
      yield { type: "stop", reason: "content_filter", providerReason: chunk.promptFeedback.blockReason };
      return;
    }
  }
  if (!finishReason) {
    throw new ModelProviderError({ code: "stream_interrupted", provider: name, message: "stream ended before a finishReason" });
  }
  yield { type: "stop", reason: stopReasonFor(finishReason, toolCallCount > 0), providerReason: finishReason };
}
