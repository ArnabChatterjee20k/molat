import type { TokenUsage } from "./model.ts";

/** The cache counts of a usage event, from a provider's report. A count that is missing, zero or malformed is left out. */
export function cachedTokens(read: unknown, write?: unknown): Pick<TokenUsage, "cacheReadTokens" | "cacheWriteTokens"> {
  return {
    ...(isTokenCount(read) ? { cacheReadTokens: read } : {}),
    ...(isTokenCount(write) ? { cacheWriteTokens: write } : {}),
  };
}

function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
