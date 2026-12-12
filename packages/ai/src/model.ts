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

/** The result of running a tool, sent back to the model in a user message. */
export type ToolResultPart = {
  type: "tool_result";
  toolCallId: string;
  toolName: string;
  output: string;
  isError?: boolean;
};

export type UserMessage = { role: "user"; content: string | Array<TextPart | ToolResultPart> };
export type AssistantMessage = { role: "assistant"; content: string | Array<TextPart | ToolCallPart> };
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
  maxOutputTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
};

/** Token counts for one model call so far. Each usage event replaces the previous one. */
export type TokenUsage = { inputTokens: number; outputTokens: number };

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
  | ({ type: "tool_call" } & Omit<ToolCallPart, "type">)
  | ({ type: "usage" } & TokenUsage)
  | { type: "stop"; reason: StopReason; providerReason?: string };

/**
 * One model backend. `stream` yields text and complete tool calls as they arrive,
 * then usage, and always ends with exactly one `stop` event. Aborting `request.signal`
 * makes the iterator throw the signal's reason; HTTP and stream errors throw `ModelProviderError`.
 */
export interface ModelProvider {
  readonly name: string;
  readonly defaultModel: string;
  stream(request: ModelRequest): AsyncIterable<ModelEvent>;
}

export type ProviderOptions = {
  apiKey: string;
  baseUrl?: string;
  defaultModel?: string;
  /** Injected for tests and custom runtimes; defaults to the global fetch. */
  fetch?: typeof fetch;
};

export type MessagePart = TextPart | ToolCallPart | ToolResultPart;

/** A message's content as parts; a plain string is one text part. */
export function partsOf(message: Message): MessagePart[] {
  return typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
}
