// Edits a store doesn't have yet, when the page they were typed in goes away without closing the document.
import "fake-indexeddb/auto";
import { BackendError, type DocumentStore, type Identity } from "@molat/backend";
import { createMemoryBackend } from "@molat/backend-conformance";
import type { Doc, Editor } from "@molat/engine";
import { clearLocalCopy } from "@molat/offline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { BrowserPages } from "../../../../test-support/browser-pages.ts";

const ada: Identity = { actor: { kind: "user", id: "ada" } };
const grace: Identity = { actor: { kind: "user", id: "grace" } };
const databaseName = "molat-user-ada";
const docOf = (text: string): Doc => ({ blocks: [{ id: "p", type: "paragraph", content: [{ text }] }] });
const textOf = (doc: Doc | undefined): string => (doc?.blocks[0]?.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("");

let pages: BrowserPages;
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  pages = new BrowserPages();
  for (const [name, value] of Object.entries(pages.globals())) vi.stubGlobal(name, value);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await clearLocalCopy("all", { databaseName, force: true });
  vi.unstubAllGlobals();
});

function type(editor: Editor, text: string): void {
  const result = editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text }] }], actor: ada.actor });
  if (!result.ok) throw new Error(result.error.message);
}

const offline = (): Promise<never> => Promise.reject(new BackendError("offline", "down"));
type Save = DocumentStore["save"];

/** A memory store. Each `open` is a page of its own, with its own copy of the code and the network it was given. */
async function setUp(options: { create?: undefined } = {}) {
  const memory = createMemoryBackend();
  const store = memory.backend(ada).documents!;
  const others = memory.backend(grace).documents!;
  await others.save("doc", docOf("!"), null);
  const open = async (network: { save?: Save; isDown?: boolean; isSamePage?: boolean } = {}, documentId = "doc") => {
    const documents: DocumentStore = {
      load: (id) => (network.isDown ? offline() : store.load(id)),
      save: (id, doc, version) => (network.isDown ? offline() : (network.save ?? store.save.bind(store))(id, doc, version)),
      create: (doc) => (network.isDown ? offline() : store.create!(doc)),
      ...options,
    };
    if (!network.isSamePage) vi.resetModules();
    const { openSaved } = await import("../../src/backend/open-saved.ts");
    return openSaved({ identity: ada, documents }, documentId);
  };
  const saveAsOther = async (text: string) => others.save("doc", docOf(text), (await others.load("doc"))!.version);
  const stored = async (id = "doc") => textOf((await others.load(id))?.doc);
  return { open, store, saveAsOther, stored };
}

interface StoredText {
  documentId: string;
  iv: null;
  bytes: Uint8Array;
  isSaved: boolean;
}

async function inUpdates<T>(ask: (updates: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = ask(db.transaction("updates", "readwrite").objectStore("updates"));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

/** The documents this browser keeps unsaved text of. */
const keptHere = async (): Promise<string[]> => (await inUpdates<StoredText[]>((updates) => updates.getAll())).map((record) => record.documentId);

/** What a record holds, as the first version of this code (#922) reads and writes it. */
function readKept({ bytes }: StoredText): unknown {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, bytes);
  return JSON.parse(ydoc.getMap("text").get("text") as string);
}

const failureOf = (closing: Promise<void>): Promise<unknown> => closing.then(() => null, (error: unknown) => error);

for (const [name, save] of [
  ["offline", offline],
  ["slow", () => new Promise<never>(() => {})],
  ["refusing", () => Promise.reject(new BackendError("too-large", "too big"))],
] satisfies [string, Save][]) {
  it(`brings back what was typed when the page crashes and the store is ${name}`, async () => {
    const { open, stored } = await setUp();
    const opened = await open({ save });
    type(opened.editor, "b");
    await vi.advanceTimersByTimeAsync(1500);
    type(opened.editor, "a");
    await vi.advanceTimersByTimeAsync(1500);
    pages.crash();

    const again = await open();
    expect(textOf(again.editor.doc)).toBe("ab!");
    await again.save();
    expect([again.status, again.conflict, await stored(), await keptHere()]).toEqual(["saved", null, "ab!", []]);
  });
}

it("writes at most about once a second while someone types on, and never falls further behind", async () => {
  const { open } = await setUp();
  const opened = await open({ isDown: false, save: offline });
  const put = vi.spyOn(IDBObjectStore.prototype, "put");
  // Never a pause long enough for a save.
  for (let key = 0; key < 100; key++) {
    type(opened.editor, "x");
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(put.mock.calls.length).toBeGreaterThan(5);
  expect(put.mock.calls.length).toBeLessThanOrEqual(11);
  pages.crash();
  expect(textOf((await open()).editor.doc).length).toBeGreaterThan(85);
});

it("keeps the last keystroke when the page is hidden", async () => {
  const { open } = await setUp();
  const opened = await open({ save: offline });
  type(opened.editor, "last ");
  pages.hide();
  pages.crash();
  expect(textOf((await open()).editor.doc)).toBe("last !");
});

/** As Chrome often does for a page that is unloading: its writes to IndexedDB are asked for and dropped. */
async function leaveWithoutIndexedDB(): Promise<void> {
  const { put } = IDBObjectStore.prototype;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const dropped = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...record) {
    const request = put.apply(this, record);
    this.transaction.abort();
    return request;
  });
  pages.leave();
  await vi.advanceTimersByTimeAsync(10);
  expect(dropped).toHaveBeenCalled();
  dropped.mockRestore();
}

it("a page that goes away keeps its last keystroke when the browser drops its IndexedDB write", async () => {
  const { open, stored } = await setUp();
  const opened = await open({ save: offline });
  type(opened.editor, "older ");
  await vi.advanceTimersByTimeAsync(1500);
  type(opened.editor, "last ");
  await leaveWithoutIndexedDB();

  const again = await open();
  expect(textOf(again.editor.doc)).toBe("last older !");
  await again.save();
  expect([await stored(), await keptHere(), pages.leftHere()]).toEqual(["last older !", [], []]);
});

it("clearLocalCopy also asks for and clears what a page left while it went away", async () => {
  const { open } = await setUp();
  type((await open({ save: offline })).editor, "last ");
  await leaveWithoutIndexedDB();
  for (const scope of ["all", { documentId: "doc" }] as const) {
    await expect(clearLocalCopy(scope, { databaseName })).rejects.toMatchObject({ code: "pending-changes", documentIds: ["doc"] });
  }
  await clearLocalCopy({ documentId: "elsewhere" }, { databaseName, force: true });
  await clearLocalCopy("all", { databaseName: "molat-user-grace", force: true });
  expect(pages.leftHere()).toHaveLength(1);
  await clearLocalCopy({ documentId: "doc" }, { databaseName, force: true });
  expect(pages.leftHere()).toEqual([]);
  expect(textOf((await open()).editor.doc)).toBe("!");
});

it("leaves nothing behind once a save has succeeded, also when the page was hidden before", async () => {
  const { open } = await setUp();
  const opened = await open();
  type(opened.editor, "a");
  pages.hide();
  await vi.waitFor(async () => expect(await keptHere()).toEqual(["unsaved:doc"]));
  await opened.save();
  expect(await keptHere()).toEqual([]);
  pages.hide();
  await opened.close();
  expect([await keptHere(), pages.leftHere()]).toEqual([[], []]);
});

it("of two tabs, neither brings back or deletes the other's text", async () => {
  const { open, stored } = await setUp();
  const first = await open({ save: offline });
  type(first.editor, "first ");
  await vi.advanceTimersByTimeAsync(1500);

  const second = await open();
  expect(textOf(second.editor.doc)).toBe("!");
  type(second.editor, "second ");
  await second.close();
  expect([await stored(), await keptHere()]).toEqual(["second !", ["unsaved:doc"]]);

  pages.crash();
  const again = await open();
  await again.save();
  expect(await stored()).toBe("second !");
  expect(await stored(again.conflict!.draftId!)).toBe("first !");
});

it("a tab hidden right after its first keystroke keeps its text to itself, and goes on keeping", async () => {
  const { open, stored } = await setUp();
  const first = await open({ save: offline });
  type(first.editor, "x");
  pages.hide();
  const second = await open();
  expect(textOf(second.editor.doc)).toBe("!");
  type(second.editor, "second ");
  await second.save();

  type(first.editor, "more ");
  expect(await failureOf(first.close())).toMatchObject({ isKeptInBrowser: true });
  const again = await open();
  expect(textOf(again.editor.doc)).toBe("more x!");
  expect(await stored()).toBe("second !");
});

it("goes on keeping what is typed after the database was deleted, and nothing before that", async () => {
  const { open } = await setUp();
  const deleteDatabase = () =>
    new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(databaseName);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  const quiet = await open({ save: offline });
  type(quiet.editor, "gone ");
  await vi.advanceTimersByTimeAsync(1500);
  await deleteDatabase();
  pages.hide();
  expect(await failureOf(quiet.close())).toMatchObject({ isKeptInBrowser: false });
  expect(pages.leftHere()).toEqual([]);
  expect(textOf((await open()).editor.doc)).toBe("!");

  const opened = await open({ save: offline });
  type(opened.editor, "before ");
  await vi.advanceTimersByTimeAsync(1500);
  await deleteDatabase();
  type(opened.editor, "after ");
  await vi.advanceTimersByTimeAsync(1500);
  expect(await keptHere()).toEqual(["unsaved:doc"]);
  type(opened.editor, "last ");
  expect(await failureOf(opened.close())).toMatchObject({ isKeptInBrowser: true });
  expect(textOf((await open()).editor.doc)).toBe("last after before !");
});

it("two tabs restored at once share out what two crashed ones left", async () => {
  const { open } = await setUp();
  for (const text of ["one ", "two "]) {
    type((await open({ save: offline })).editor, text);
    await vi.advanceTimersByTimeAsync(1500);
  }
  pages.crash();
  const restored = await Promise.all([open({ save: offline }), open({ save: offline }), open({ save: offline })]);
  expect(restored.map(({ editor }) => textOf(editor.doc)).sort()).toEqual(["!", "one !", "two !"]);
});

for (const isDown of [false, true]) {
  it(`opened twice at once in one page, the one that stays has the kept text, with the store ${isDown ? "offline" : "online"}`, async () => {
    const { open, stored } = await setUp();
    type((await open({ save: offline })).editor, "mine ");
    pages.hide();
    pages.crash();
    vi.resetModules();

    // As React does in StrictMode: the first is closed as soon as it is open.
    const network = { isSamePage: true, ...(isDown ? { save: (async () => (await new Promise((resolve) => setTimeout(resolve, 20)), offline())) as Save } : {}) };
    const first = open(network).then((opened) => failureOf(opened.close()));
    const opened = await open(network);
    await first;
    expect(textOf(opened.editor.doc)).toBe("mine !");
    delete network.save;
    type(opened.editor, "more ");
    await opened.save();
    expect([opened.conflict, await stored()]).toEqual([null, "more mine !"]);
  });
}

it("a save that arrived without an answer before the crash is no conflict, also with newer edits", async () => {
  const { open, store, stored } = await setUp();
  const opened = await open({ save: async (id, doc, version) => (await store.save(id, doc, version), new Promise<never>(() => {})) });
  type(opened.editor, "sent ");
  await vi.advanceTimersByTimeAsync(1100);
  type(opened.editor, "newer ");
  await vi.advanceTimersByTimeAsync(1100);
  pages.crash();

  const again = await open();
  await again.save();
  expect([again.conflict, await stored()]).toEqual([null, "newer sent !"]);
});

it("a save on its way when the page crashes is no conflict, also when an older text was kept before it", async () => {
  const { open, store, stored } = await setUp();
  const opened = await open({ save: async (id, doc, version) => (await store.save(id, doc, version), new Promise<never>(() => {})) });
  type(opened.editor, "older ");
  pages.hide();
  type(opened.editor, "sent ");
  void opened.save();
  await vi.advanceTimersByTimeAsync(100);
  pages.crash();

  const again = await open();
  expect([again.status, again.conflict, await stored(), textOf(again.editor.doc)]).toEqual(["saved", null, "sent older !", "sent older !"]);
});

it("an edit typed while a save was on its way is kept on top of that save", async () => {
  const { open, store, stored } = await setUp();
  const network = { isDown: false, save: (async (id, doc, version) => (await new Promise((resolve) => setTimeout(resolve, 300)), store.save(id, doc, version))) as Save };
  const opened = await open(network);
  type(opened.editor, "saved ");
  await vi.advanceTimersByTimeAsync(1100);
  type(opened.editor, "newer ");
  await vi.advanceTimersByTimeAsync(400);
  network.isDown = true;
  pages.crash();

  const again = await open();
  await again.save();
  expect([again.conflict, await stored()]).toEqual([null, "newer saved !"]);
});

it("discard() gives up what was kept", async () => {
  const { open } = await setUp();
  const opened = await open({ save: offline });
  type(opened.editor, "mine ");
  await vi.advanceTimersByTimeAsync(1500);
  await opened.discard();
  type(opened.editor, "more ");
  pages.hide();
  await vi.advanceTimersByTimeAsync(1500);
  expect(await keptHere()).toEqual([]);
});

it("clearLocalCopy asks first, and an open document writes nothing back after it", async () => {
  const { open } = await setUp();
  const opened = await open({ save: offline });
  type(opened.editor, "mine ");
  // Nothing is stored yet; the open document says that it has edits.
  await expect(clearLocalCopy({ documentId: "doc" }, { databaseName })).rejects.toMatchObject({ code: "pending-changes", documentIds: ["doc"] });
  await vi.advanceTimersByTimeAsync(1500);
  await expect(clearLocalCopy("all", { databaseName })).rejects.toMatchObject({ code: "pending-changes", documentIds: ["doc"] });

  vi.spyOn(console, "warn").mockImplementation(() => {});
  await clearLocalCopy({ documentId: "doc" }, { databaseName, force: true });
  type(opened.editor, "more ");
  pages.hide();
  await vi.advanceTimersByTimeAsync(1500);
  expect(await failureOf(opened.close())).toMatchObject({ code: "offline", isKeptInBrowser: false });
  expect(await keptHere()).toEqual([]);
});

it("clearLocalCopy of one document also clears what a closed page kept of it, and only that", async () => {
  const { open } = await setUp();
  for (const documentId of ["doc", "other"]) {
    const opened = await open({ save: offline }, documentId);
    opened.editor.apply({ ops: [{ type: "insert_inline", blockId: opened.editor.doc.blocks[0]!.id, offset: 0, inlines: [{ text: "mine" }] }], actor: ada.actor });
    await failureOf(opened.close());
  }
  await expect(clearLocalCopy({ documentId: "doc" }, { databaseName })).rejects.toMatchObject({ code: "pending-changes", documentIds: ["doc"] });
  expect((await keptHere()).sort()).toEqual(["unsaved:doc", "unsaved:other"]);
  await clearLocalCopy({ documentId: "doc" }, { databaseName, force: true });
  expect(await keptHere()).toEqual(["unsaved:other"]);
});

it("words typed after a conflict come back with the original document, and go to the draft", async () => {
  const { open, saveAsOther, stored } = await setUp();
  const network = { isDown: false };
  const opened = await open(network);
  await saveAsOther("theirs");
  type(opened.editor, "mine ");
  await opened.save();
  const draftId = opened.conflict!.draftId!;
  network.isDown = true;
  type(opened.editor, "last ");
  expect(await failureOf(opened.close())).toMatchObject({ code: "offline", isKeptInBrowser: true });
  // The first version of this code doesn't know drafts. Without a version it never saves over the original.
  const [record] = await inUpdates<StoredText[]>((updates) => updates.getAll());
  expect(readKept(record!)).toMatchObject({ version: null });

  const again = await open();
  expect([textOf(again.editor.doc), again.conflict]).toEqual(["last mine !", { draftId }]);
  await again.save();
  expect([await stored(), await stored(draftId), await keptHere()]).toEqual(["theirs", "last mine !", []]);
  await again.close();
  expect(textOf((await open()).editor.doc)).toBe("theirs");
});

it("those words also come back when the draft itself is opened", async () => {
  const { open, saveAsOther, stored } = await setUp();
  const network = { isDown: false };
  const opened = await open(network);
  await saveAsOther("theirs");
  type(opened.editor, "mine ");
  await opened.save();
  const draftId = opened.conflict!.draftId!;
  network.isDown = true;
  type(opened.editor, "last ");
  await failureOf(opened.close());

  const draft = await open({}, draftId);
  expect([textOf(draft.editor.doc), draft.conflict]).toEqual(["last mine !", null]);
  await draft.save();
  expect([await stored(draftId), await keptHere()]).toEqual(["last mine !", []]);
});

it("without Web Locks, keeps nothing before close(), as no tab could tell whose it is", async () => {
  vi.stubGlobal("navigator", {});
  const { open } = await setUp();
  const opened = await open({ save: offline });
  type(opened.editor, "mine ");
  await vi.advanceTimersByTimeAsync(1500);
  expect(await keptHere()).toEqual([]);
  expect(await failureOf(opened.close())).toMatchObject({ isKeptInBrowser: true });
  expect(textOf((await open()).editor.doc)).toBe("mine !");
});

it("reads the text the first version of this code kept, and skips what it can't read", async () => {
  const { open, store, stored } = await setUp();
  await (await open()).close();
  const { version } = (await store.load("doc"))!;
  for (const text of ["not JSON", JSON.stringify({ doc: docOf("old !"), version, unanswered: null })]) {
    const ydoc = new Y.Doc();
    ydoc.getMap("text").set("text", text);
    await inUpdates((updates) => updates.add({ documentId: "unsaved:doc", iv: null, bytes: Y.encodeStateAsUpdate(ydoc), isSaved: false } satisfies StoredText));
  }
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const opened = await open();
  await opened.save();
  expect([opened.conflict, await stored()]).toEqual([null, "old !"]);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(await keptHere()).toEqual(["unsaved:doc"]);
});
