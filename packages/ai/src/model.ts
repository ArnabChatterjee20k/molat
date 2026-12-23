// The provider-neutral shape of a model call: what goes in, and the events that come back.

export type TextPart = { type: "text"; text: string };

/** A tool call the model made. `providerMetadata` is opaque and must be sent back unchanged. */
export type ToolCallPart = {
  type: "tool_call";
  id: string;
  name: string;
  input: unknown;
  providerMetadata?: Record<string, unknown>;
};

/**
 * The model's reasoning before an answer or tool call. Providers that need it back (Anthropic,
 * within a tool-use turn) get it unchanged and in place; `providerMetadata` holds the signature.
 */
export type ReasoningPart = {
  type: "reasoning";
  text: string;
  providerMetadata?: Record<string, unknown>;
};

/** The result of running a tool, sent back to the model in a user message. */
export type ToolResultPart = {
  type: "tool_result";
  toolCallId: string;
  toolName: string;
  output: string;
  isError?: boolean;
};

export type UserMessage = { role: "user"; content: string | Array<TextPart | ToolResultPart> };
/** Send assistant content back as it streamed, reasoning included, so tool-use turns stay intact. */
export type AssistantMessage = { role: "assistant"; content: string | Array<TextPart | ReasoningPart | ToolCallPart> };
export type Message = UserMessage | AssistantMessage;

export type ToolDefinition = {
  name: string;
  description?: string;
  /** JSON Schema for the tool's input object. */
  inputSchema: Record<string, unknown>;
};

export type ModelRequest = {
  /** Falls back to the provider's default model. */
  model?: string;
  system?: string;
  messages: Message[];
  tools?: ToolDefinition[];
  /** Defaults to the provider's `defaultOutputLimit`. */
  maxOutputTokens?: number;
  /** Not sent to Anthropic: API version 2026-10-21 rejects sampling parameters. */
  temperature?: number;
  signal?: AbortSignal;
};

/** Token counts for one model call so far. Each usage event replaces the previous one. */
export type TokenUsage = {
  /** Every token of the prompt, those read from or written to the provider's cache included. */
  inputTokens: number;
  outputTokens: number;
  /** The part of `inputTokens` read from the cache. Absent when there is none or the provider doesn't say. */
  cacheReadTokens?: number;
  /** The part of `inputTokens` written to the cache. Absent when there is none or the provider doesn't say. */
  cacheWriteTokens?: number;
};

export type StopReason =
  | "end"
  | "max_tokens"
  | "stop_sequence"
  | "tool_calls"
  | "refusal"
  | "content_filter"
  | "budget_exceeded"
  | "other";

export type ModelEvent =
  | { type: "text"; text: string }
  | ({ type: "reasoning" } & Omit<ReasoningPart, "type">)
  | ({ type: "tool_call" } & Omit<ToolCallPart, "type">)
  | ({ type: "usage" } & TokenUsage)
  | { type: "stop"; reason: StopReason; providerReason?: string };

/**
 * One model backend. `stream` yields text, complete reasoning blocks and complete tool calls as they arrive,
 * then usage, and always ends with exactly one `stop` event. Aborting `request.signal`
 * makes the iterator throw the signal's reason; HTTP and stream errors throw `ModelProviderError`.
 */
export interface ModelProvider {
  readonly name: string;
  readonly defaultModel: string;
  /** The output limit (reasoning included) a call gets when the request sets none. Budgets hold this much. */
  readonly defaultOutputLimit: number;
  stream(request: ModelRequest): AsyncIterable<ModelEvent>;
}

export type ProviderOptions = {
  apiKey: string;
  baseUrl?: string;
  defaultModel?: string;
  /** Overrides the provider's `defaultOutputLimit`, for a default model with a different maximum. */
  defaultOutputLimit?: number;
  /** Injected for tests and custom runtimes; defaults to the global fetch. */
  fetch?: typeof fetch;
};

export type MessagePart = TextPart | ReasoningPart | ToolCallPart | ToolResultPart;

/** A message's content as parts; a plain string is one text part. */
export function partsOf(message: Message): MessagePart[] {
  return typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
}
