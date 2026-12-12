import { afterEach, describe, expect, it, vi } from "vitest";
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
