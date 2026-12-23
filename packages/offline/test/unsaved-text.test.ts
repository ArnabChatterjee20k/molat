// What an open document does with it is tested in packages/sync/test/backend/kept-text.test.ts.
import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { BrowserPages } from "../../../test-support/browser-pages.ts";
import { clearLocalCopy } from "../src/local-store.ts";
import { UnsavedTextStore } from "../src/unsaved-text.ts";

const open = (databaseName: string) => UnsavedTextStore.open("doc", { databaseName, hasUnsavedEdits: () => false });

it("a write that had to wait doesn't bring back a text dropped meanwhile, or replace a newer one", async () => {
  const store = await open("molat-unsaved-order");
  await store.keep({ text: "first", draftId: null });
  const [late] = await Promise.all([store.keep({ text: "saved", draftId: null }), store.drop()]);
  expect(late).toBe(false);
  expect(await store.keep({ text: "again", draftId: null })).toBe(true);
  const kept = await Promise.all([store.keep({ text: "older", draftId: null }), store.keep({ text: "newer", draftId: null }, true)]);
  expect(kept).toEqual([false, true]);
  await store.close();

  const next = await open("molat-unsaved-order");
  expect(await next.takeOver(({ text }) => text)).toBe("newer");
  await next.drop();
  expect(await next.takeOver(({ text }) => text)).toBeNull();
  await next.close();
});

it("a text left while the page went away is asked for before clearing, and dropped with the rest", async () => {
  const databaseName = "molat-unsaved-left";
  const pages = new BrowserPages();
  for (const [name, value] of Object.entries(pages.globals())) vi.stubGlobal(name, value);
  const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
    throw new DOMException("dropped", "AbortError");
  });
  try {
    const store = await open(databaseName);
    await expect(store.keep({ text: "last", draftId: null }, true)).rejects.toThrow("dropped");
    expect(pages.leftHere()).toHaveLength(1);
    await expect(clearLocalCopy("all", { databaseName })).rejects.toMatchObject({ code: "pending-changes", documentIds: ["doc"] });
    await store.drop();
    expect(pages.leftHere()).toEqual([]);
    await store.close();
  } finally {
    put.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("of what a page left in both places, the newer text comes back", async () => {
  const databaseName = "molat-unsaved-order-of-places";
  const pages = new BrowserPages();
  for (const [name, value] of Object.entries(pages.globals())) vi.stubGlobal(name, value);
  try {
    const store = await open(databaseName);
    const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
      throw new DOMException("dropped", "AbortError");
    });
    await expect(store.keep({ text: "older", draftId: null }, true)).rejects.toThrow("dropped");
    put.mockRestore();
    // The page came back, but went away again before it could remove the older one.
    const remove = vi.spyOn(localStorage, "removeItem").mockImplementation(() => {});
    await store.keep({ text: "newer", draftId: null });
    remove.mockRestore();
    pages.crash();

    const next = await open(databaseName);
    expect(await next.takeOver(({ text }) => text)).toBe("newer");
    expect(pages.leftHere()).toEqual([]);
    await next.close();
    await store.close();
  } finally {
    vi.unstubAllGlobals();
  }
});
