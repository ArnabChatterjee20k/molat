---
id: 11
title: AI: BYOK provider adapters, streaming, metering
status: in-progress
owner: agent-ai
branch: feat/ai
---

## Goal
packages/ai: one small interface for chat/stream/tool-calls across providers, with bring-your-own-key storage. No document logic yet (issue 8 builds agent document operations on top).

## Scope
- `ModelProvider` interface: `stream(request) → AsyncIterable<ModelEvent>` (text deltas, tool calls, usage, stop reason), abortable via AbortSignal.
- Adapters using plain fetch (no vendor SDKs unless justified): Anthropic Messages API, OpenAI-compatible Chat Completions (covers OpenAI, Azure OpenAI, Mistral, Groq, Ollama, vLLM via base URL), Google Gemini. Bedrock left as a stub issue.
- Key store: `KeyStore` interface + an implementation encrypting keys with AES-256-GCM under a master key from env (`MOLAT_KEY_ENCRYPTION_KEY`); keys never logged or returned in full.
- Usage metering per workspace with a budget cap that stops a run cleanly.
- Default model ids: read the latest from each provider's docs at the time of writing; Anthropic default `claude-opus-5-5`.

## Done when
Adapter tests against recorded fixture streams (SSE samples written to match each provider's documented format), key store tests, budget tests. No network in tests. Typecheck and tests green.
