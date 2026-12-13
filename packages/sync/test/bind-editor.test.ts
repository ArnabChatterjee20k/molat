import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createEditor, findBlock, type Operation } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";

const fromPeer = Symbol("peer");

/** Two Y.Docs that pass every update to each other, as over a connection. */
function connected(): { a: Y.Doc; b: Y.Doc } {
  const a = new Y.Doc();
  const b = new Y.Doc();
  a.clientID = 1;
  b.clientID = 2;
  a.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== fromPeer) Y.applyUpdate(b, update, fromPeer);
  });
  b.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== fromPeer) Y.applyUpdate(a, update, fromPeer);
  });
  return { a, b };
}

describe("bindEditor", () => {
  it("applies remote edits to content the schema doesn't know, which the same local edits can't make", () => {
    const { a, b } = connected();
    // `a` is a newer client: its schema has a callout_v9 block that the editor's default schema lacks.
    const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "end" }] } }]);
    const editor = createEditor({ doc: readDoc(b) });
    const refused: string[] = [];
    const binding = bindEditor(b, editor, { onRemoteRefused: (error) => refused.push(error.code) });

    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "c", type: "callout_v9", children: [{ id: "cp", type: "paragraph", content: [{ text: "inside" }] }] } }]);
    const intoUnknown: Operation[] = [{ type: "insert_inline", blockId: "cp", offset: 0, inlines: [{ text: "remote " }] }];
    peer.applyOperations(intoUnknown);
    expect(refused).toEqual([]);
    expect(findBlock(editor.doc, "c")?.type).toBe("callout_v9");
    expect(findBlock(editor.doc, "cp")!.content).toEqual([{ text: "remote inside" }]);

    const local = editor.apply({ ops: intoUnknown, actor: editor.actor });
    expect(local.ok ? "ok" : local.error.code).toBe("read_only_content");

    // Local edits still reach the other Y.Doc, and remote ones are not written back as local.
    expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 3, inlines: [{ text: "!" }] }], actor: editor.actor }).ok).toBe(true);
    expect(readDoc(a)).toEqual(editor.doc);
    expect(readDoc(b)).toEqual(editor.doc);

    binding.destroy();
    peer.applyOperations([{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "x" }] }]);
    expect(findBlock(editor.doc, "p")!.content).toEqual([{ text: "end!" }]);
    peer.destroy();
  });

  it("writes changes that listeners make in reply to a remote change", () => {
    const { a, b } = connected();
    const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "ab" }] } }]);
    const editor = createEditor({ doc: readDoc(b) });
    const binding = bindEditor(b, editor);
    let replied = false;
    editor.subscribe(() => {
      if (replied) return;
      replied = true;
      expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: ">" }] }], actor: editor.actor }).ok).toBe(true);
    });
    peer.applyOperations([{ type: "insert_inline", blockId: "p", offset: 2, inlines: [{ text: "c" }] }]);
    expect(findBlock(editor.doc, "p")!.content).toEqual([{ text: ">abc" }]);
    expect(readDoc(a)).toEqual(editor.doc);
    binding.destroy();
    peer.destroy();
  });

  it("writes a listener's reply to a local change after that change, even when the listener was subscribed first", () => {
    const { a, b } = connected();
    const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "ab" }] } }]);
    const editor = createEditor({ doc: readDoc(b) });
    let replied = false;
    editor.subscribe(() => {
      if (replied) return;
      replied = true;
      expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 3, inlines: [{ text: "!" }] }], actor: editor.actor }).ok).toBe(true);
    });
    const binding = bindEditor(b, editor);
    expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 2, inlines: [{ text: "c" }] }], actor: editor.actor }).ok).toBe(true);
    expect(findBlock(editor.doc, "p")!.content).toEqual([{ text: "abc!" }]);
    expect(readDoc(b)).toEqual(editor.doc);
    expect(readDoc(a)).toEqual(editor.doc);
    binding.destroy();
    peer.destroy();
  });

  it("throws a remote transaction the editor refuses when onRemoteRefused is left out", () => {
    const { a, b } = connected();
    const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "ab" }] } }]);
    const editor = createEditor({ doc: { blocks: [{ id: "q", type: "paragraph", content: [] }] } });
    const binding = bindEditor(b, editor);
    expect(() => peer.applyOperations([{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "x" }] }])).toThrow(/refused a remote transaction \(\w+\)/);
    expect(findBlock(editor.doc, "q")).toBeDefined();
    binding.destroy();
    peer.destroy();
  });

  it("writes a listener's reply to a remote change even when it uses the remote change's actor", () => {
    const { a, b } = connected();
    const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "ab" }] } }]);
    const editor = createEditor({ doc: readDoc(b) });
    const binding = bindEditor(b, editor);
    let replied = false;
    editor.subscribe((change) => {
      if (replied) return;
      replied = true;
      expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: ">" }] }], actor: change.actor }).ok).toBe(true);
    });
    peer.applyOperations([{ type: "insert_inline", blockId: "p", offset: 2, inlines: [{ text: "c" }] }]);
    expect(findBlock(editor.doc, "p")!.content).toEqual([{ text: ">abc" }]);
    expect(readDoc(a)).toEqual(editor.doc);
    binding.destroy();
    peer.destroy();
  });

  it("reports a remote transaction the editor refuses instead of dropping it", () => {
    const { a, b } = connected();
    const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "ab" }] } }]);
    // An editor whose Doc is not what the Y.Doc holds: the remote edit points at a block it lacks.
    const editor = createEditor({ doc: { blocks: [{ id: "q", type: "paragraph", content: [] }] } });
    const refused: string[] = [];
    const binding = bindEditor(b, editor, { onRemoteRefused: (error) => refused.push(error.code) });
    peer.applyOperations([{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "x" }] }]);
    expect(refused).toHaveLength(1);
    binding.destroy();
    peer.destroy();
  });
});
