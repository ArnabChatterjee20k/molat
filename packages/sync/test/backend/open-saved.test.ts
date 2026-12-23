// The save loop's failure rules, against a store the test can hold up, cut off or change behind its back.
import { BackendError, type DocumentStore, type Identity } from "@molat/backend";
import { createMemoryBackend } from "@molat/backend-conformance";
import type { Doc, Editor } from "@molat/engine";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openSaved } from "../../src/backend/index.ts";

const ada: Identity = { actor: { kind: "user", id: "ada" } };
const grace: Identity = { actor: { kind: "user", id: "grace" } };
const docOf = (text: string): Doc => ({ blocks: [{ id: "p", type: "paragraph", content: [{ text }] }] });
const textOf = (doc: Doc | undefined): string => JSON.stringify(doc?.blocks.map((block) => block.content));

beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => void vi.useRealTimers());

function type(editor: Editor, text: string): void {
  const result = editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text }] }], actor: ada.actor });
  if (!result.ok) throw new Error(result.error.message);
}

/** A memory store whose `save` the test can replace. */
function setUp(change: (store: DocumentStore) => Partial<DocumentStore> = () => ({})) {
  const memory = createMemoryBackend();
  const store = memory.backend(ada).documents!;
  const documents: DocumentStore = { load: store.load.bind(store), save: store.save.bind(store), create: store.create!.bind(store), ...change(store) };
  return { open: () => openSaved({ identity: ada, documents }, "doc", { starter: docOf("!") }), others: memory.backend(grace).documents!, store };
}

it("saves once after a burst of edits, and only after an edit", async () => {
  const saves: Doc[] = [];
  const { open, store } = setUp((inner) => ({ save: (id, doc, version) => (saves.push(doc), inner.save(id, doc, version)) }));
  const opened = await open();
  await vi.advanceTimersByTimeAsync(5000);
  expect(await store.load("doc")).toBeNull();

  type(opened.editor, "b");
  type(opened.editor, "a");
  expect(opened.status).toBe("unsaved");
  await vi.advanceTimersByTimeAsync(1100);
  expect(opened.status).toBe("saved");
  expect(saves.map(textOf)).toEqual([textOf(opened.editor.doc)]);
});

it("keeps a version that lost a conflict as a draft, with the edits after it, and overwrites nothing", async () => {
  const { open, others, store } = setUp();
  await others.save("doc", docOf("first"), null);
  const opened = await open();
  await others.save("doc", docOf("theirs"), (await others.load("doc"))!.version);

  type(opened.editor, "mine ");
  await opened.save();
  const draftId = opened.conflict!.draftId!;
  type(opened.editor, "still ");
  await vi.advanceTimersByTimeAsync(1100);

  expect(textOf((await store.load("doc"))!.doc)).toContain("theirs");
  expect(textOf((await store.load(draftId))!.doc)).toContain("still mine first");
  expect(opened.status).toBe("saved");

  await opened.replaceTheirs();
  expect(textOf((await store.load("doc"))!.doc)).toContain("still mine first");
  expect(opened.conflict).toBeNull();
});

it("without create, holds the version in the page until the user chooses", async () => {
  const { open, others, store } = setUp(() => ({ create: undefined }));
  const opened = await open();
  await others.save("doc", docOf("theirs"), null);
  type(opened.editor, "mine");
  await opened.save();
  type(opened.editor, "more ");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(opened.conflict).toEqual({ draftId: null });
  expect(opened.status).toBe("unsaved");
  expect(textOf((await store.load("doc"))!.doc)).toContain("theirs");
});

it("takes its own save for its own when the answer was lost, even with newer edits", async () => {
  let isAnswerLost = true;
  const { open, store } = setUp((inner) => ({
    async save(id, doc, version) {
      const saved = await inner.save(id, doc, version);
      if (isAnswerLost) throw new BackendError("offline", "no answer");
      return saved;
    },
  }));
  const opened = await open();
  type(opened.editor, "one ");
  await vi.advanceTimersByTimeAsync(1100);
  expect(opened.status).toBe("waiting");
  type(opened.editor, "two ");
  isAnswerLost = false;
  await vi.advanceTimersByTimeAsync(3000);
  expect(opened.conflict).toBeNull();
  expect(opened.status).toBe("saved");
  expect(textOf((await store.load("doc"))!.doc)).toContain("two one !");
});

it("tries a failed save again by itself, no sooner than the backend asks", async () => {
  let failures = 1;
  const { open } = setUp((inner) => ({
    save: (id, doc, version) => (failures-- > 0 ? Promise.reject(new BackendError("rate-limited", "slow down", { retryAfterMs: 9000 })) : inner.save(id, doc, version)),
  }));
  const opened = await open();
  type(opened.editor, "a");
  await vi.advanceTimersByTimeAsync(9000);
  expect(opened.status).toBe("waiting");
  await vi.advanceTimersByTimeAsync(1500);
  expect(opened.status).toBe("saved");
});

it("stops on a refusal, and tries again with the next edit", async () => {
  let isRefused = true;
  const { open } = setUp((inner) => ({ save: (id, doc, version) => (isRefused ? Promise.reject(new BackendError("too-large", "too big")) : inner.save(id, doc, version)) }));
  const opened = await open();
  type(opened.editor, "a");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(opened.status).toBe("stopped");
  isRefused = false;
  type(opened.editor, "b");
  await vi.advanceTimersByTimeAsync(1100);
  expect(opened.status).toBe("saved");
});

it("saves everything typed before save() was called, also after a save that failed", async () => {
  let isDown = true;
  const { open, store } = setUp((inner) => ({ save: (id, doc, version) => (isDown ? Promise.reject(new BackendError("offline", "down")) : inner.save(id, doc, version)) }));
  const opened = await open();
  type(opened.editor, "one ");
  await opened.save();
  expect(opened.status).toBe("waiting");
  type(opened.editor, "two ");
  isDown = false;
  await opened.save();
  await opened.close();
  expect(textOf((await store.load("doc"))!.doc)).toContain("two one !");
});

it("replaces theirs, also when an edit's save comes due while it loads their version", async () => {
  let loadMs = 0;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const { open, others, store } = setUp((inner) => ({
    load: async (id) => (await wait(loadMs), inner.load(id)),
    save: async (id, doc, version) => (await wait(loadMs), inner.save(id, doc, version)),
  }));
  const opening = open();
  await vi.advanceTimersByTimeAsync(1);
  const opened = await opening;
  await others.save("doc", docOf("theirs"), null);
  type(opened.editor, "mine ");
  await vi.advanceTimersByTimeAsync(1100);
  expect(opened.conflict?.draftId).toBeTruthy();

  loadMs = 1500;
  type(opened.editor, "more ");
  const replacing = opened.replaceTheirs();
  await vi.advanceTimersByTimeAsync(10_000);
  await replacing;
  expect(opened.status).toBe("saved");
  expect(opened.conflict).toBeNull();
  expect(textOf((await store.load("doc"))!.doc)).toContain("more mine !");
});
