// @vitest-environment happy-dom
// connectBackend on a real <molat-editor>: which way a document is opened, when it can be edited, and what is left behind.
import "fake-indexeddb/auto";
import type { Backend, Identity } from "@molat/backend";
import { createMemoryBackend } from "@molat/backend-conformance";
import "@molat/elements";
import type { MolatEditor } from "@molat/elements";
import type { Doc, Editor, Selection } from "@molat/engine";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectBackend, openCollaborative, type ConnectedDocument } from "../../src/backend/index.ts";

const ada: Identity = { actor: { kind: "user", id: "ada" } };
const starter: Doc = { blocks: [{ id: "p", type: "paragraph", content: [{ text: "Start" }] }] };
let element: MolatEditor;
let documentId: string;
let documentCount = 0;
const opened: ConnectedDocument[] = [];

beforeEach(() => {
  element = document.createElement("molat-editor");
  document.body.append(element);
  documentId = `connected-${++documentCount}`;
});
afterEach(async () => {
  for (const each of opened.splice(0)) await each.close();
  element.remove();
});

async function connect(backend: Backend, id = documentId): Promise<ConnectedDocument> {
  const connected = await connectBackend(backend, id, element, { starter, catchUpEveryMs: 50 });
  opened.push(connected);
  return connected;
}

function type(editor: Editor, text: string): void {
  const result = editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text }] }], actor: editor.actor });
  if (!result.ok) throw new Error(result.error.message);
}

const shownText = (): string => element.querySelector("[data-block-id]")?.textContent ?? "";

it("opens in realtime with updates, else saves with documents, else keeps the document in this browser", async () => {
  const { updates, documents } = createMemoryBackend().backend(ada);
  for (const [backend, kind] of [
    [{ identity: ada, updates, documents }, "realtime"],
    [{ identity: ada, documents }, "saved"],
    [{ identity: ada }, "local"],
  ] as const) {
    const connected = await connect(backend, `${documentId}-${kind}`);
    expect(connected.kind).toBe(kind);
    expect(element.controller).toBe(connected.editor);
    expect([shownText(), element.readOnly, element.documentId]).toEqual(["Start", false, `${documentId}-${kind}`]);
  }
});

it("without a starter, a new document is an empty paragraph to type in", async () => {
  const connected = await connectBackend({ identity: ada }, documentId, element);
  opened.push(connected);
  expect(connected.editor.doc.blocks.map(({ type, content }) => [type, content])).toEqual([["paragraph", []]]);
});

it("is read-only while the backend takes no edits, and then as the page had it", async () => {
  let access: "edit" | "read" = "edit";
  const memory = createMemoryBackend({ accessFor: () => access });
  await connect(memory.backend(ada));
  access = "read";
  await memory.restart();
  await vi.waitFor(() => expect(element.readOnly).toBe(true));
  access = "edit";
  await memory.restart();
  await vi.waitFor(() => expect(element.readOnly).toBe(false));

  // A page in a reading mode of its own stays in it.
  element.readOnly = true;
  access = "read";
  const another = await connect(memory.backend(ada));
  await vi.waitFor(() => expect(another.isReadOnly).toBe(true));
  access = "edit";
  await memory.restart();
  await vi.waitFor(() => expect(another.isReadOnly).toBe(false));
  expect(element.readOnly).toBe(true);
});

it("a reader's text is never editable, not even while it first shows", async () => {
  const documents = { load: async () => ({ doc: starter, version: "1", isReadOnly: true }), save: () => Promise.reject(new Error("no saves")) };
  const readOnlyWhenShown: boolean[] = [];
  const setController = vi.spyOn(element, "controller", "set");
  setController.mockImplementation(function (this: MolatEditor, controller) {
    readOnlyWhenShown.push(this.readOnly);
    setController.mockRestore();
    this.controller = controller;
  });
  await connect({ identity: ada, documents });
  expect(readOnlyWhenShown).toEqual([true]);
  expect(element.querySelector("[role=textbox]")!.getAttribute("aria-readonly")).toBe("true");
});

it("uploads images to the backend's assets, and closing gives the element back what the page had set", async () => {
  const own = { upload: async () => ({ url: "https://example.com/own.png" }) };
  const assets = { upload: async () => ({ url: "https://example.com/a.png" }) };
  element.assets = own;
  const connected = await connect({ identity: ada, assets });
  expect(element.assets).toBe(assets);
  await connected.close();
  expect([element.assets, element.documentId, element.controller]).toEqual([own, "", null]);
});

it("closing saves the last edit", async () => {
  const { documents } = createMemoryBackend().backend(ada);
  const connected = await connect({ identity: ada, documents });
  type(connected.editor, "last ");
  await connected.close();
  expect(JSON.stringify((await documents!.load(documentId))!.doc)).toContain("last Start");
});

it("of two documents asked for at once, shows the one asked for last, and closing the other leaves it there", async () => {
  let answerFirst!: () => void;
  const isFirstAnswered = new Promise<void>((resolve) => (answerFirst = resolve));
  const documents = {
    load: async (id: string) => {
      if (id === "first") await isFirstAnswered;
      return { doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: id }] }] }, version: "1" };
    },
    save: async () => ({ version: "2" }),
  };
  const first = connect({ identity: ada, documents }, "first");
  const second = await connect({ identity: ada, documents }, "second");
  answerFirst();
  await (await first).close();
  expect([shownText(), element.controller === second.editor, element.documentId]).toEqual(["second", true, "second"]);

  const third = await connect({ identity: ada, documents }, "third");
  await second.close();
  expect([shownText(), element.controller === third.editor]).toEqual(["third", true]);
});

it("shows someone's name when they move or type, not when this person's edit moves them, whichever order the two are heard in", async () => {
  const memory = createMemoryBackend();
  const connected = await connect(memory.backend(ada));
  const grace = await openCollaborative(memory.backend({ actor: { kind: "user", id: "grace" } }), documentId);
  try {
    const peer = () => element.querySelector(".molat-peer")!;
    const forget = () => peer().removeAttribute("data-named");
    const graceAt = (offset: number) => grace.editor.apply({ ops: [], actor: grace.editor.actor, selectionAfter: { kind: "text", anchor: { blockId: "p", offset }, head: { blockId: "p", offset } } });
    const typeAt = (editor: Editor, offset: number) => editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset, inlines: [{ text: "x" }] }], actor: editor.actor });
    let offset = 3;
    const graceMoves = async (to: number) => {
      graceAt((offset = to));
      await vi.waitFor(() => expect(element.peers).toMatchObject([{ caret: { offset: to } }]));
    };
    await graceMoves(3);
    expect(peer().hasAttribute("data-named")).toBe(true);

    const checkEdits = async () => {
      for (const at of [0, "at their caret", 0] as const) {
        forget();
        const drawn = vi.spyOn(element.view!, "drawnRangeOf");
        typeAt(connected.editor as Editor, at === 0 ? 0 : (element.peers[0] as { caret: { offset: number } }).caret.offset);
        const { caret } = element.peers[0] as { caret: { blockId: string; offset: number } };
        await new Promise((resolve) => requestAnimationFrame(resolve));
        expect(peer().hasAttribute("data-named")).toBe(false);
        expect(drawn.mock.calls[0]![0]).toEqual({ kind: "text", anchor: caret, head: caret });
        drawn.mockRestore();
        offset = caret.offset;
      }
      // Grace's own typing at her caret does show it.
      await vi.waitFor(() => expect(grace.editor.doc).toEqual(connected.editor.doc));
      await graceMoves(offset - 1);
      forget();
      typeAt(grace.editor, offset);
      await vi.waitFor(() => expect(connected.editor.doc).toEqual(grace.editor.doc));
      expect(peer().hasAttribute("data-named")).toBe(true);
    };
    await checkEdits();
    // Back in the page, the element hears of an edit after the places that already hold it.
    element.remove();
    await Promise.resolve();
    document.body.append(element);
    await checkEdits();
  } finally {
    await grace.close();
  }
});

it("leaves the element as it was when the document can't be opened", async () => {
  const documents = { load: () => Promise.reject(new Error("down")), save: () => Promise.reject(new Error("down")) };
  await connect({ identity: ada });
  const before = element.controller;
  await expect(connect({ identity: ada, documents }, "other")).rejects.toThrow("down");
  expect([element.controller, element.documentId, element.readOnly]).toEqual([before, documentId, false]);
});

it("gives the element the other people here, with their caret and selection, until it is closed", async () => {
  const memory = createMemoryBackend();
  const connected = await connect(memory.backend(ada));
  const grace = await openCollaborative(memory.backend({ actor: { kind: "user", id: "grace" } }), documentId);
  try {
    const select = (selection: Selection) => grace.editor.apply({ ops: [], actor: grace.editor.actor, selectionAfter: selection });
    const at = (offset: number) => ({ blockId: "p", offset });
    const shown = () => element.peers.map(({ caret, selection }) => ({ caret, selection }));

    select({ kind: "text", anchor: at(1), head: at(4) });
    await vi.waitFor(() => expect(shown()).toEqual([{ caret: at(4), selection: { kind: "text", anchor: at(1), head: at(4) } }]));
    type(connected.editor as Editor, "Hi ");
    expect(shown()).toEqual([{ caret: at(7), selection: { kind: "text", anchor: at(4), head: at(7) } }]);
    await vi.waitFor(() => expect(grace.editor.doc.blocks[0]!.content).toEqual([{ text: "Hi Start" }]));
    select({ kind: "text", anchor: at(5), head: at(5) });
    await vi.waitFor(() => expect(shown()).toEqual([{ caret: at(5), selection: null }]));
    select({ kind: "blocks", blockIds: ["p"] });
    await vi.waitFor(() => expect(shown()).toEqual([{ caret: null, selection: { kind: "blocks", blockIds: ["p"] } }]));

    // More selected blocks than a presence state can hold: they are still in the list.
    const blockIds = Array.from({ length: 200 }, (_, index) => `a-block-with-a-long-id-${index}`);
    grace.editor.apply({
      ops: blockIds.map((id, index) => ({ type: "insert_block" as const, parentId: null, index: index + 1, block: { id, type: "paragraph", content: [] } })),
      actor: grace.editor.actor,
      selectionAfter: { kind: "blocks", blockIds },
    });
    await vi.waitFor(() => expect(shown()).toEqual([{ caret: null, selection: null }]));
  } finally {
    await grace.close();
  }
  await vi.waitFor(() => expect(element.peers).toEqual([]));
});
