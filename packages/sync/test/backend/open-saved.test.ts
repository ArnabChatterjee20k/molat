// The save loop's failure rules, against a store the test can hold up, cut off or change behind its back.
import "fake-indexeddb/auto";
import { BackendError, type DocumentStore, type Identity } from "@molat/backend";
import { createMemoryBackend } from "@molat/backend-conformance";
import { clearLocalCopy } from "@molat/offline";
import type { Doc, Editor } from "@molat/engine";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openSaved, type MergeHook, type SavedOptions } from "../../src/backend/open-saved.ts";

const ada: Identity = { actor: { kind: "user", id: "ada" } };
const grace: Identity = { actor: { kind: "user", id: "grace" } };
const docOf = (text: string): Doc => ({ blocks: [{ id: "p", type: "paragraph", content: [{ text }] }] });
const textOf = (doc: Doc | undefined): string => JSON.stringify(doc?.blocks.map((block) => block.content));

beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(async () => {
  vi.useRealTimers();
  await clearLocalCopy("all", { databaseName: "molat-user-ada", force: true });
});

function type(editor: Editor, text: string): void {
  const result = editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text }] }], actor: ada.actor });
  if (!result.ok) throw new Error(result.error.message);
}

/** A memory store whose `save` the test can replace. */
function setUp(change: (store: DocumentStore) => Partial<DocumentStore> = () => ({})) {
  const memory = createMemoryBackend();
  const store = memory.backend(ada).documents!;
  const documents: DocumentStore = { load: store.load.bind(store), save: store.save.bind(store), create: store.create!.bind(store), ...change(store) };
  return { open: (options: SavedOptions = {}) => openSaved({ identity: ada, documents }, "doc", { starter: docOf("!"), ...options }), others: memory.backend(grace).documents!, store };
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

const failureOf = (closing: Promise<void>): Promise<unknown> =>
  closing.then(
    () => null,
    (error: unknown) => error,
  );
const never = new Promise<never>(() => {});

it("closing takes no longer than its limit when a save never answers, and keeps the text", async () => {
  let isAnswering = false;
  const { open, store } = setUp((inner) => ({ save: (id, doc, version) => (isAnswering ? inner.save(id, doc, version) : never) }));
  const opened = await open();
  type(opened.editor, "mine ");
  const closing = failureOf(opened.close());
  await vi.advanceTimersByTimeAsync(11_000);
  expect(await closing).toMatchObject({ code: "offline", isKeptInBrowser: true });

  isAnswering = true;
  const again = await open();
  await again.save();
  expect(textOf((await store.load("doc"))!.doc)).toContain("mine !");
  expect(again.conflict).toBeNull();
});

it("opening again waits for the save still going on, so the next edit is no conflict", async () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const { open, store } = setUp((inner) => ({ save: async (id, doc, version) => (await wait(500), inner.save(id, doc, version)) }));
  const opened = await open();
  type(opened.editor, "first ");
  const closing = opened.close();
  const again = await open();
  await closing;
  expect(textOf(again.editor.doc)).toContain("first !");
  type(again.editor, "second ");
  await again.save();
  expect([again.conflict, again.status]).toEqual([null, "saved"]);
  expect(textOf((await store.load("doc"))!.doc)).toContain("second first !");
});

it("a kept text whose save arrived after all is no conflict, also when someone has edited since", async () => {
  let isAnswerLost = true;
  const { open, others } = setUp((inner) => ({
    save: async (id, doc, version) => {
      const saved = await inner.save(id, doc, version);
      return isAnswerLost ? Promise.reject(new BackendError("offline", "no answer")) : saved;
    },
  }));
  const opened = await open();
  type(opened.editor, "mine ");
  expect(await failureOf(opened.close())).toMatchObject({ code: "offline" });
  isAnswerLost = false;
  const again = await open();
  expect([textOf(again.editor.doc), again.status]).toEqual([textOf(opened.editor.doc), "saved"]);
  await again.close();
  await others.save("doc", docOf("theirs"), (await others.load("doc"))!.version);
  const third = await open();
  expect(textOf(third.editor.doc)).toContain("theirs");
});

it("a kept text never replaces what someone saved meanwhile: it becomes a draft", async () => {
  let isDown = true;
  const { open, others, store } = setUp((inner) => ({ save: (id, doc, version) => (isDown ? Promise.reject(new BackendError("offline", "down")) : inner.save(id, doc, version)) }));
  const opened = await open();
  type(opened.editor, "mine ");
  await failureOf(opened.close());
  await others.save("doc", docOf("theirs"), null);
  isDown = false;
  const again = await open();
  await again.save();
  expect(textOf((await store.load("doc"))!.doc)).toContain("theirs");
  expect(textOf((await store.load(again.conflict!.draftId!))!.doc)).toContain("mine !");
  await again.close();
  expect(textOf((await open()).editor.doc)).toContain("theirs");
});

it("without create, a conflict's version is kept over a close, until the user gives it up", async () => {
  const { open, others } = setUp(() => ({ create: undefined }));
  const opened = await open();
  await others.save("doc", docOf("theirs"), null);
  type(opened.editor, "mine ");
  expect(await failureOf(opened.close())).toMatchObject({ code: "conflict", isKeptInBrowser: true });

  const again = await open();
  await again.save();
  expect([textOf(again.editor.doc), again.conflict]).toEqual([textOf(opened.editor.doc), { draftId: null }]);
  await again.discard();
  await again.close();
  expect(textOf((await open()).editor.doc)).toContain("theirs");
});

it("says that nothing is kept when this browser can't", async () => {
  const { open } = setUp(() => ({ save: () => Promise.reject(new BackendError("too-large", "too big")) }));
  vi.stubGlobal("indexedDB", undefined);
  const opened = await open();
  type(opened.editor, "mine ");
  const failure = await failureOf(opened.close());
  vi.unstubAllGlobals();
  expect(failure).toMatchObject({ code: "document-too-large", isKeptInBrowser: false });
});

it("tries a save refused for lack of access again by itself, and can be edited once it is taken", async () => {
  let isRefused = true;
  const { open } = setUp((inner) => ({ save: (id, doc, version) => (isRefused ? Promise.reject(new BackendError("forbidden", "403")) : inner.save(id, doc, version)) }));
  const opened = await open();
  type(opened.editor, "a");
  await opened.save();
  expect(opened.isReadOnly).toBe(true);
  isRefused = false;
  await vi.advanceTimersByTimeAsync(31_000);
  expect([opened.isReadOnly, opened.status]).toEqual([false, "saved"]);
});

// Two people in different blocks: ada types in "p", grace changes "q".
const twoBlocks = (p: string, q: string): Doc => ({ blocks: [...docOf(p).blocks, { id: "q", type: "paragraph", content: [{ text: q }] }] });
const textsIn = (doc: Doc | undefined): unknown[] => doc!.blocks.map((block) => (block.content![0] as { text: string }).text);
/** Block by block, as `mergeByBlock` does. */
const mergeBlocks: MergeHook = (base, ours, theirs) => {
  const textIn = (doc: Doc, id: string): string => JSON.stringify(doc.blocks.find((block) => block.id === id));
  const conflicts = base.blocks.filter(({ id }) => new Set([base, ours, theirs].map((doc) => textIn(doc, id))).size === 3);
  return { doc: { blocks: base.blocks.map(({ id }) => (textIn(ours, id) === textIn(base, id) ? theirs : ours).blocks.find((block) => block.id === id)!) }, conflicts };
};

/** A store that merges by itself. With `isAnswerLost` it stores, but its answer never arrives. */
function mergingStore(state: { isAnswerLost?: boolean; saveMs?: number } = {}) {
  const versions = new Map<string, Doc>();
  return setUp((inner) => ({
    async load(id) {
      const loaded = await inner.load(id);
      if (loaded) versions.set(loaded.version, loaded.doc);
      return loaded;
    },
    async save(id, doc, version) {
      if (state.saveMs) await new Promise((resolve) => setTimeout(resolve, state.saveMs));
      const current = await inner.load(id);
      const isStale = current && version !== null && current.version !== version;
      const merge = isStale ? await mergeBlocks(versions.get(version)!, doc, current.doc) : null;
      if (merge?.conflicts.length) throw new BackendError("conflict", "both changed a block");
      const saved = await inner.save(id, merge?.doc ?? doc, merge ? current!.version : version);
      versions.set(saved.version, merge?.doc ?? doc);
      if (state.isAnswerLost) throw new BackendError("offline", "no answer");
      return merge ? { version: saved.version, merge } : saved;
    },
  }));
}

for (const [name, start, options] of [
  ["a store that merges", () => mergingStore(), {}],
  ["a merge hook", () => setUp(), { merge: mergeBlocks }],
] as const) {
  it(`with ${name}, shows what someone else changed, and the next saves keep it`, async () => {
    const { open, others, store } = start();
    await others.save("doc", twoBlocks("one", "two"), null);
    const opened = await open(options);
    await others.save("doc", twoBlocks("one", "theirs"), (await others.load("doc"))!.version);

    type(opened.editor, "mine ");
    await opened.save();
    expect([textsIn(opened.editor.doc), opened.status, opened.conflict]).toEqual([["mine one", "theirs"], "saved", null]);
    type(opened.editor, "still ");
    await opened.save();
    expect(textsIn((await store.load("doc"))!.doc)).toEqual(["still mine one", "theirs"]);

    // Again, from the version the merge made.
    await others.save("doc", twoBlocks("still mine one", "theirs again"), (await others.load("doc"))!.version);
    type(opened.editor, "and ");
    await opened.save();
    expect(textsIn((await store.load("doc"))!.doc)).toEqual(["and still mine one", "theirs again"]);

    // Undo takes back this person's typing only.
    while (opened.editor.can("undo")) opened.editor.run("undo");
    expect(textsIn(opened.editor.doc)).toEqual(["one", "theirs again"]);
  });

  it(`with ${name}, a block both changed ends in a draft`, async () => {
    const { open, others, store } = start();
    await others.save("doc", twoBlocks("one", "two"), null);
    const opened = await open(options);
    await others.save("doc", twoBlocks("theirs", "two"), (await others.load("doc"))!.version);
    type(opened.editor, "mine ");
    await opened.save();
    expect(textsIn((await store.load("doc"))!.doc)).toEqual(["theirs", "two"]);
    expect(textsIn((await store.load(opened.conflict!.draftId!))!.doc)).toEqual(["mine one", "two"]);
  });
}

it("keeps what is typed while a save that merges is on its way", async () => {
  const state = { saveMs: 0 };
  const { open, others, store } = mergingStore(state);
  await others.save("doc", twoBlocks("one", "two"), null);
  const opened = await open();
  await others.save("doc", twoBlocks("one", "theirs"), (await others.load("doc"))!.version);
  type(opened.editor, "first ");
  state.saveMs = 500;
  const saving = opened.save();
  await vi.advanceTimersByTimeAsync(100);
  type(opened.editor, "then ");
  await vi.advanceTimersByTimeAsync(500);
  await saving;
  expect([textsIn(opened.editor.doc), opened.status]).toEqual([["then first one", "theirs"], "unsaved"]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(opened.status).toBe("saved");
  expect(textsIn((await store.load("doc"))!.doc)).toEqual(["then first one", "theirs"]);
});

it("what was typed in a block the merge changed becomes a draft, and the merge stays", async () => {
  const state = { saveMs: 0 };
  const { open, others, store } = mergingStore(state);
  await others.save("doc", twoBlocks("one", "two"), null);
  const opened = await open();
  await others.save("doc", twoBlocks("one", "theirs"), (await others.load("doc"))!.version);
  type(opened.editor, "first ");
  state.saveMs = 500;
  const saving = opened.save();
  await vi.advanceTimersByTimeAsync(100);
  expect(opened.editor.apply({ ops: [{ type: "insert_inline", blockId: "q", offset: 3, inlines: [{ text: " typed" }] }], actor: ada.actor }).ok).toBe(true);
  await vi.advanceTimersByTimeAsync(500);
  await saving;
  expect(textsIn((await store.load("doc"))!.doc)).toEqual(["first one", "theirs"]);
  expect(textsIn((await store.load(opened.conflict!.draftId!))!.doc)).toEqual(["first one", "two typed"]);
  expect(opened.status).toBe("saved");
});

it("a merge whose answer got lost is shown after the retry, also when the page was closed in between", async () => {
  for (const isClosed of [false, true]) {
    const state = { isAnswerLost: false };
    const { open, others, store } = mergingStore(state);
    await others.save("doc", twoBlocks("one", "two"), null);
    let opened = await open();
    await others.save("doc", twoBlocks("one", "theirs"), (await others.load("doc"))!.version);
    type(opened.editor, "mine ");
    state.isAnswerLost = true;
    await opened.save();
    expect([textsIn(opened.editor.doc), opened.status]).toEqual([["mine one", "two"], "waiting"]);
    type(opened.editor, "more ");
    if (isClosed) await failureOf(opened.close());
    state.isAnswerLost = false;
    if (isClosed) opened = await open();
    await opened.save();
    await opened.save();
    expect(textsIn(opened.editor.doc)).toEqual(["more mine one", "theirs"]);
    expect(textsIn((await store.load("doc"))!.doc)).toEqual(["more mine one", "theirs"]);
    await opened.close();
  }
});

it("merges again when yet another version was saved meanwhile, and gives up after a few times", async () => {
  let pushes = 0;
  const { open, others, store } = setUp((inner) => ({
    async save(id, doc, version) {
      if (pushes-- > 0) await inner.save(id, twoBlocks("one", `push ${pushes}`), (await inner.load(id))!.version);
      return inner.save(id, doc, version);
    },
  }));
  await others.save("doc", twoBlocks("one", "two"), null);
  const opened = await open({ merge: mergeBlocks });
  pushes = 3;
  type(opened.editor, "mine ");
  await opened.save();
  expect([textsIn((await store.load("doc"))!.doc), opened.conflict]).toEqual([["mine one", "push 0"], null]);
  pushes = 100;
  type(opened.editor, "more ");
  await opened.save();
  expect(textsIn((await store.load(opened.conflict!.draftId!))!.doc)).toEqual(["more mine one", "push 0"]);
});

it("goes on from a merge the hook made when the answer to its save got lost", async () => {
  let isAnswerLost = false;
  const { open, others, store } = setUp((inner) => ({
    async save(id, doc, version) {
      const saved = await inner.save(id, doc, version);
      if (isAnswerLost) throw new BackendError("offline", "no answer");
      return saved;
    },
  }));
  await others.save("doc", twoBlocks("one", "two"), null);
  const opened = await open({ merge: mergeBlocks });
  await others.save("doc", twoBlocks("one", "theirs"), (await others.load("doc"))!.version);
  type(opened.editor, "mine ");
  isAnswerLost = true;
  await opened.save();
  expect(opened.status).toBe("waiting");
  isAnswerLost = false;
  type(opened.editor, "more ");
  await opened.save();
  expect([textsIn(opened.editor.doc), opened.status, opened.conflict]).toEqual([["more mine one", "theirs"], "saved", null]);
  expect(textsIn((await store.load("doc"))!.doc)).toEqual(["more mine one", "theirs"]);
});

it("a merge hook that fails, or gives no document, ends in a draft", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const hooks: MergeHook[] = [() => null, () => { throw new Error("broken"); }, () => Promise.reject(new Error("broken"))];
  for (const merge of hooks) {
    const { open, others, store } = setUp();
    await others.save("doc", twoBlocks("one", "two"), null);
    const opened = await open({ merge });
    await others.save("doc", twoBlocks("one", "theirs"), (await others.load("doc"))!.version);
    type(opened.editor, "mine ");
    await opened.save();
    expect(textsIn((await store.load("doc"))!.doc)).toEqual(["one", "theirs"]);
    expect(textsIn((await store.load(opened.conflict!.draftId!))!.doc)).toEqual(["mine one", "two"]);
    await opened.close();
  }
  expect(warn).toHaveBeenCalledTimes(2);
  warn.mockRestore();
});
