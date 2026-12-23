// What an open document does with it is tested in packages/sync/test/backend/kept-text.test.ts.
import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { UnsavedTextStore } from "../src/unsaved-text.ts";

const open = (databaseName: string) => UnsavedTextStore.open("doc", { databaseName, hasUnsavedEdits: () => false });

it("a write that had to wait doesn't bring back a text dropped meanwhile, or replace a newer one", async () => {
  const store = await open("molat-unsaved-order");
  const [late] = await Promise.all([store.keep({ text: "saved", draftId: null }), store.drop()]);
  expect(late).toBe(false);
  await store.keep({ text: "first", draftId: null });
  const kept = await Promise.all([store.keep({ text: "older", draftId: null }), store.keep({ text: "newer", draftId: null }, true)]);
  expect(kept).toEqual([false, true]);
  await store.close();

  const next = await open("molat-unsaved-order");
  expect(await next.takeOver(({ text }) => text)).toBe("newer");
  await next.drop();
  expect(await next.takeOver(({ text }) => text)).toBeNull();
  await next.close();
});
