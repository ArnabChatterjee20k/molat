// Output limits shared by the token and cost budgets.

import { ModelProviderError } from "./errors.ts";
import type { ModelEvent, ModelProvider } from "./model.ts";

/** The output limit, under a budget, for a model whose maximum is not configured. Every supported model accepts it. */
const unknownModelOutputLimit = 8192;

/** The most output a model may produce: its configured maximum, the provider's own for its default model, else 8192. */
export function modelOutputLimit(provider: ModelProvider, model: string, outputLimits: Record<string, number> | undefined): number {
  // The model id can come from a request: only own entries count, so "constructor" cannot resolve to a built-in.
  const configured = outputLimits && Object.hasOwn(outputLimits, model) ? outputLimits[model] : undefined;
  return configured ?? (model === provider.defaultModel ? provider.defaultOutputLimit : unknownModelOutputLimit);
}

/** Names the budget as the source of the output limit when a provider rejects the request. */
export async function* explainRejectedLimit(
  events: AsyncIterable<ModelEvent>,
  limit: number | undefined,
  budgetName = "workspace budget",
): AsyncGenerator<ModelEvent> {
  try {
    yield* events;
  } catch (error) {
    if (limit === undefined || !(error instanceof ModelProviderError) || error.code !== "bad_request") throw error;
    throw new ModelProviderError({
      code: "bad_request",
      provider: error.provider,
      ...(error.status !== undefined ? { status: error.status } : {}),
      message: `${error.message.slice(error.provider.length + 2)} (the ${budgetName} set the output limit to ${limit})`,
      fix: "Set the model's maximum in outputLimits (or the provider's defaultOutputLimit for its default model), or pass maxOutputTokens within it.",
    });
  }
}
