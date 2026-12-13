import { afterEach, describe, expect, it, vi } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { closeRuleOf, retryHintMs } from "../src/connection.ts";
import { documentUrl, requestPersistentStorage } from "../src/index.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("requestPersistentStorage", () => {
  it("resolves false where the Storage API is missing", async () => {
    vi.stubGlobal("navigator", {});
    expect(await requestPersistentStorage()).toBe(false);
  });

  it("does not ask again when storage is already persistent", async () => {
    const persist = vi.fn(async () => true);
    vi.stubGlobal("navigator", { storage: { persisted: async () => true, persist } });
    expect(await requestPersistentStorage()).toBe(true);
    expect(persist).not.toHaveBeenCalled();
  });

  it("returns the browser's answer, and false when asking throws", async () => {
    vi.stubGlobal("navigator", { storage: { persisted: async () => false, persist: async () => false } });
    expect(await requestPersistentStorage()).toBe(false);
    vi.stubGlobal("navigator", { storage: { persisted: async () => false, persist: async () => true } });
    expect(await requestPersistentStorage()).toBe(true);
    vi.stubGlobal("navigator", {
      storage: {
        persist: async () => {
          throw new Error("denied");
        },
      },
    });
    expect(await requestPersistentStorage()).toBe(false);
  });
});

describe("documentUrl", () => {
  it("serves the document at <base>/collab/<id>, with no token in it", () => {
    expect(documentUrl("wss://collab.example.com", "doc-1")).toBe("wss://collab.example.com/collab/doc-1");
    expect(documentUrl("wss://example.com/api/", "doc 1")).toBe("wss://example.com/api/collab/doc%201");
  });
});

describe("closeRuleOf", () => {
  it("follows the 44xx don't-retry and 45xx retry ranges, with the named exceptions", () => {
    expect(closeRuleOf(1009)).toBe("too-large");
    expect(closeRuleOf(4413)).toBe("too-large");
    expect(closeRuleOf(4401)).toBe("refresh-token");
    expect(closeRuleOf(4403)).toBe("read-only");
    expect(closeRuleOf(4429)).toBe("rate-limited");
    expect(closeRuleOf(4529)).toBe("rate-limited");
    expect(closeRuleOf(4400)).toBe("stop");
    expect(closeRuleOf(4499)).toBe("stop");
    expect(closeRuleOf(4500)).toBe("retry");
    expect(closeRuleOf(4599)).toBe("retry");
    expect(closeRuleOf(1006)).toBe("retry");
    expect(closeRuleOf(1012)).toBe("retry");
  });
});

describe("retryHintMs", () => {
  it("reads a retry-after=<seconds> hint from a close reason, and nothing else", () => {
    expect(retryHintMs("too many messages; retry-after=2")).toBe(2_000);
    expect(retryHintMs("retry-after=0.25")).toBe(250);
    expect(retryHintMs("too many messages")).toBeNull();
    expect(retryHintMs("retry-after=soon")).toBeNull();
    expect(retryHintMs("retry-after=-5")).toBeNull();
    expect(retryHintMs("xretry-after=5")).toBeNull();
    expect(retryHintMs("retry-after=1e9")).toBeNull();
  });

  it("reads a hostile reason in bounded time", () => {
    const hostile = "retry-after=1".repeat(50_000) + "x";
    retryHintMs(hostile);
    const { ms, value } = timeFastest(() => retryHintMs(hostile));
    expect(value).toBeNull();
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
