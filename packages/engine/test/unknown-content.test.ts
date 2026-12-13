import { describe, expect, it } from "vitest";
import { applyTransaction, createEditor, createState, defaultSchema, findUnknownContent, MAX_ATTR_NESTING, MAX_ATTR_VALUES, redo, runCommand, undo, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc, EditorState, JsonValue, Operation, Result, Selection } from "../src/index.ts";

const ann: Actor = { kind: "user", id: "ann" };
const peer: Actor = { kind: "user", id: "peer" };

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

const callout: Block = {
  id: "c",
  type: "callout_v9",
  attrs: { tone: "warn", future: { a: [1, 2] } },
  extra: { createdBy: "v9" },
  children: [{ id: "cp", type: "paragraph", content: [{ text: "inside" }] }],
};

/** A newer client's document: an unknown block, mark, atom and attr, and extra fields everywhere. */
function newerDoc(): Doc {
  return {
    blocks: [
      { id: "p1", type: "paragraph", attrs: { align: "center" }, extra: { lastEditor: "x" }, content: [{ text: "ab", marks: [{ type: "glow", attrs: { size: 2 } }], extra: { cid: 1 } }, { type: "poll", attrs: { q: "?" } }, { text: "cd", marks: [{ type: "bold", extra: { k: true } }] }] },
      callout,
      { id: "p2", type: "paragraph", content: [{ text: "end" }] },
    ],
  };
}

const open = (doc: Doc = newerDoc()): EditorState =>
  createState({ doc, selection: { kind: "text", anchor: { blockId: "p2", offset: 3 }, head: { blockId: "p2", offset: 3 } } });
const block = (state: EditorState, id: string) => {
  const stack = [...state.doc.blocks];
  while (stack.length) {
    const b = stack.pop()!;
    if (b.id === id) return b;
    stack.push(...(b.children ?? []));
  }
  return undefined;
};
const apply = (state: EditorState, ops: Operation[], options: { remote?: boolean } = {}) =>
  options.remote ? applyTransaction(state, { ops, actor: peer, addToHistory: false }, { origin: "remote" }) : applyTransaction(state, { ops, actor: ann });
const codeOf = (result: Result<unknown>) => (result.ok ? "ok" : result.error.code);

describe("content the schema doesn't know", () => {
  it("loads, and comes back unchanged", () => {
    const doc = newerDoc();
    const state = open(doc);
    expect(JSON.parse(JSON.stringify(state.doc))).toEqual(doc);
  });

  it("is listed for the editor to warn about", () => {
    expect(findUnknownContent(open().doc, defaultSchema)).toEqual([
      { kind: "attr", name: "align", blockId: "p1", owner: "paragraph" },
      { kind: "extra", name: "lastEditor", blockId: "p1", owner: "paragraph" },
      { kind: "extra", name: "cid", blockId: "p1", owner: "text" },
      { kind: "mark", name: "glow", blockId: "p1" },
      { kind: "atom", name: "poll", blockId: "p1" },
      { kind: "extra", name: "k", blockId: "p1", owner: "bold" },
      { kind: "block", name: "callout_v9", blockId: "c" },
    ]);
  });

  it("stays unchanged while the user edits around it, and is saved as it came", () => {
    let state = open();
    state = must(runCommand(state, "insertText", { text: "!" }, ann, { time: 0 })).state;
    state = must(apply(state, [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "x" }] }])).state;
    state = must(apply(state, [{ type: "split_block", blockId: "p2", offset: 1, newBlockId: "p3" }])).state;
    const reloaded = createState({ doc: JSON.parse(JSON.stringify(state.doc)) });
    expect(block(reloaded, "c")).toEqual(callout);
    expect(reloaded.doc.blocks[0]).toEqual({ id: "p1", type: "paragraph", attrs: { align: "center" }, extra: { lastEditor: "x" }, content: [{ text: "x" }, { text: "ab", marks: [{ type: "glow", attrs: { size: 2 } }], extra: { cid: 1 } }, { type: "poll", attrs: { q: "?" } }, { text: "cd", marks: [{ type: "bold", extra: { k: true } }] }] });
  });

  it("can be moved or removed as a whole block, and removal undoes", () => {
    let state = open();
    state = must(apply(state, [{ type: "move_block", blockId: "c", parentId: null, index: 2 }])).state;
    expect(state.doc.blocks.map((b) => b.id)).toEqual(["p1", "p2", "c"]);
    state = must(apply(state, [{ type: "remove_block", blockId: "c" }])).state;
    state = must(undo(state, ann)).state;
    expect(block(state, "c")).toEqual(callout);
  });

  it("is read-only inside: local edits in it, or in blocks it holds, fail with read_only_content", () => {
    const state = open();
    const cases: Operation[][] = [
      [{ type: "insert_inline", blockId: "cp", offset: 0, inlines: [{ text: "x" }] }],
      [{ type: "remove_inline", blockId: "cp", offset: 0, length: 1 }],
      [{ type: "split_block", blockId: "cp", offset: 1, newBlockId: "n" }],
      [{ type: "set_block", blockId: "c", attrs: {} }],
      [{ type: "insert_block", parentId: "c", index: 0, block: { id: "n", type: "paragraph", content: [] } }],
      [{ type: "remove_block", blockId: "cp" }],
      [{ type: "move_block", blockId: "p2", parentId: "c", index: 0 }],
      [{ type: "merge_block", blockId: "cp", intoBlockId: "p1" }],
    ];
    for (const ops of cases) expect(codeOf(apply(state, ops)), ops[0]!.type).toBe("read_only_content");
  });

  it("can't be added by local changes unless the document already has the name; typing carries on an unknown mark", () => {
    const state = open();
    expect(codeOf(apply(state, [{ type: "insert_block", parentId: null, index: 0, block: { id: "n", type: "callout_v10", content: [] } }]))).toBe("schema_violation");
    expect(codeOf(apply(state, [{ type: "add_mark", blockId: "p2", from: 0, to: 1, mark: { type: "shine" } }]))).toBe("schema_violation");
    expect(codeOf(apply(state, [{ type: "insert_inline", blockId: "p2", offset: 0, inlines: [{ type: "quiz" }] }]))).toBe("schema_violation");
    expect(codeOf(apply(state, [{ type: "set_block", blockId: "p2", attrs: { valign: "top" } }]))).toBe("schema_violation");
    // Names the document already has are not new: copying a block or a mark the way commands do.
    expect(codeOf(apply(state, [{ type: "insert_block", parentId: null, index: 0, block: { id: "n", type: "callout_v9", content: [] } }]))).toBe("ok");
    expect(codeOf(apply(state, [{ type: "add_mark", blockId: "p2", from: 0, to: 1, mark: { type: "glow" } }]))).toBe("ok");
    expect(codeOf(apply(state, [{ type: "set_block", blockId: "p2", attrs: { align: "left" } }]))).toBe("ok");
    // p1 already has "align": sending it back with a change of type is fine.
    expect(codeOf(apply(state, [{ type: "set_block", blockId: "p1", blockType: "heading", attrs: { level: 1, align: "center" } }]))).toBe("ok");
    const typed = must(apply(state, [{ type: "insert_inline", blockId: "p1", offset: 2, inlines: [{ text: "z", marks: [{ type: "glow", attrs: { size: 2 } }] }] }])).state;
    expect(typed.doc.blocks[0]!.content![0]).toEqual({ text: "ab", marks: [{ type: "glow", attrs: { size: 2 } }], extra: { cid: 1 } });
  });

  it("comes and changes freely in remote transactions", () => {
    let state = open();
    state = must(apply(state, [{ type: "insert_block", parentId: null, index: 0, block: { id: "n", type: "callout_v9", extra: { v: 9 }, content: [{ text: "new", marks: [{ type: "glow" }] }] } }], { remote: true })).state;
    state = must(apply(state, [{ type: "insert_inline", blockId: "cp", offset: 0, inlines: [{ text: "remote " }] }], { remote: true })).state;
    expect(block(state, "n")).toEqual({ id: "n", type: "callout_v9", extra: { v: 9 }, content: [{ text: "new", marks: [{ type: "glow" }] }] });
    expect(block(state, "cp")!.content).toEqual([{ text: "remote inside" }]);
  });

  it("keeps a block's extra through a merge and its undo, and a split leaves it on the first half", () => {
    let state = createState({ doc: { blocks: [{ id: "a", type: "paragraph", content: [{ text: "a" }] }, { id: "b", type: "paragraph", extra: { k: 1 }, content: [{ text: "b" }] }] } });
    state = must(apply(state, [{ type: "merge_block", blockId: "b", intoBlockId: "a" }])).state;
    state = must(undo(state, ann)).state;
    expect(state.doc.blocks[1]).toEqual({ id: "b", type: "paragraph", extra: { k: 1 }, content: [{ text: "b" }] });
    state = must(redo(state, ann)).state;
    state = must(undo(state, ann)).state;
    expect(state.doc.blocks[1]).toEqual({ id: "b", type: "paragraph", extra: { k: 1 }, content: [{ text: "b" }] });
    state = must(apply(state, [{ type: "split_block", blockId: "b", offset: 0, newBlockId: "c" }])).state;
    expect(state.doc.blocks.slice(1)).toEqual([{ id: "b", type: "paragraph", extra: { k: 1 }, content: [] }, { id: "c", type: "paragraph", content: [{ text: "b" }] }]);
  });

  it("caps the nesting of extra values and of unknown attrs, the same on load and in transactions", () => {
    let deep: JsonValue = 1;
    for (let i = 0; i <= MAX_ATTR_NESTING; i++) deep = [deep];
    const docs: Doc[] = [
      { blocks: [{ id: "a", type: "paragraph", extra: { d: deep }, content: [] }] },
      { blocks: [{ id: "a", type: "future", attrs: { d: deep } }] },
      { blocks: [{ id: "a", type: "paragraph", content: [{ text: "x", marks: [{ type: "glow", attrs: { d: deep } }] }] }] },
      { blocks: [{ id: "a", type: "future", content: [{ type: "poll", attrs: { d: deep } }] }] },
    ];
    for (const doc of docs) {
      const result = validateDoc(doc, defaultSchema);
      expect(result.ok ? "ok" : result.error.code).toBe("too_deep");
    }
    const state = open();
    expect(codeOf(apply(state, [{ type: "insert_block", parentId: null, index: 0, block: docs[1]!.blocks[0]! }], { remote: true }))).toBe("too_deep");
  });

  it("refuses malformed content inside an unknown block with schema_violation, not a crash", () => {
    for (const content of [[null], [1], [{}], [{ text: "a", marks: "bold" }], [{ text: "a", marks: [{}] }]]) {
      const doc = { blocks: [{ id: "a", type: "future", content }] } as unknown as Doc;
      let code = "ok";
      try {
        createState({ doc });
      } catch (error) {
        code = (error as { code?: string }).code ?? String(error);
      }
      expect(code, JSON.stringify(content)).toBe("schema_violation");
    }
  });

  it("commands that change a block's type keep the marks and atoms the schema doesn't know", () => {
    let state = createState({
      doc: { blocks: [{ id: "c", type: "code_block", content: [{ text: "x" }] }, { id: "p", type: "paragraph", content: [{ text: "a", marks: [{ type: "glow" }] }, { type: "poll" }] }] },
      selection: { kind: "text", anchor: { blockId: "p", offset: 0 }, head: { blockId: "p", offset: 0 } },
    });
    const joined = must(runCommand(state, "joinBackward", undefined, ann)).state;
    expect(joined.doc.blocks).toEqual([{ id: "c", type: "code_block", content: [{ text: "x" }, { text: "a", marks: [{ type: "glow" }] }, { type: "poll" }] }]);
    state = must(runCommand(state, "setBlockType", { type: "code_block" }, ann)).state;
    expect(state.doc.blocks[1]!.content).toEqual([{ text: "a", marks: [{ type: "glow" }] }, { type: "poll" }]);
  });

  it("lets the user type inside a mark that has an attr the schema doesn't know", () => {
    const link = { type: "link", attrs: { href: "https://x", rel2: "y" } };
    const state = createState({
      doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "abc", marks: [link] }] }] },
      selection: { kind: "text", anchor: { blockId: "p", offset: 1 }, head: { blockId: "p", offset: 1 } },
    });
    const typed = must(runCommand(state, "insertText", { text: "z" }, ann)).state;
    expect(typed.doc.blocks[0]!.content).toEqual([{ text: "azbc", marks: [link] }]);
  });

  it("lets Enter and list commands copy a block's attrs the schema doesn't know", () => {
    const at = (blockId: string, offset: number) => ({ kind: "text" as const, anchor: { blockId, offset }, head: { blockId, offset } });
    let state = createState({ doc: { blocks: [{ id: "p", type: "paragraph", attrs: { align: "center" }, content: [{ text: "ab" }] }] }, selection: at("p", 0) });
    state = must(runCommand(state, "splitBlock", undefined, ann)).state;
    expect(state.doc.blocks.map((b) => b.attrs)).toEqual([{ align: "center" }, { align: "center" }]);
    const item = (id: string) => ({ id, type: "list_item", children: [{ id: `${id}p`, type: "paragraph", content: [{ text: id }] }] });
    state = createState({ doc: { blocks: [{ id: "l", type: "bullet_list", attrs: { tight: true }, children: [item("i1"), item("i2"), item("i3")] }] }, selection: at("i2p", 0) });
    state = must(runCommand(state, "toggleList", { type: "bullet_list" }, ann)).state;
    expect(state.doc.blocks.filter((b) => b.type === "bullet_list").every((b) => b.attrs?.tight === true)).toBe(true);
  });

  it("restores a merged block's extra on undo after someone else edited the block it joined", () => {
    let state = createState({ doc: { blocks: [{ id: "a", type: "paragraph", content: [{ text: "a" }] }, { id: "b", type: "paragraph", extra: { k: 1 }, content: [{ text: "b" }] }] } });
    state = must(apply(state, [{ type: "merge_block", blockId: "b", intoBlockId: "a" }])).state;
    state = must(apply(state, [{ type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "P" }] }], { remote: true })).state;
    state = must(undo(state, ann)).state;
    expect(state.doc.blocks).toEqual([{ id: "a", type: "paragraph", content: [{ text: "Pa" }] }, { id: "b", type: "paragraph", extra: { k: 1 }, content: [{ text: "b" }] }]);
  });

  it("restores removed text with an unknown mark on undo after someone else typed in its block", () => {
    const glow = { type: "glow", attrs: { size: 2 } };
    let state = createState({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "ab" }, { text: "cd", marks: [glow] }] }] } });
    state = must(apply(state, [{ type: "remove_inline", blockId: "p", offset: 2, length: 2 }])).state;
    state = must(apply(state, [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "P" }] }], { remote: true })).state;
    state = must(undo(state, ann)).state;
    expect(state.doc.blocks).toEqual([{ id: "p", type: "paragraph", content: [{ text: "Pab" }, { text: "cd", marks: [glow] }] }]);
  });

  it("removes a mark by its type and attrs whatever extra it carries", () => {
    const state = createState({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "ab", marks: [{ type: "link", attrs: { href: "https://x" }, extra: { k: 1 } }] }] }] } });
    const removed = must(apply(state, [{ type: "remove_mark", blockId: "p", from: 0, to: 2, markType: "link", attrs: { href: "https://x" } }])).state;
    expect(removed.doc.blocks[0]!.content).toEqual([{ text: "ab" }]);
    expect(must(undo(removed, ann)).state.doc).toEqual(state.doc);
  });

  it("refuses null extra or attrs on inlines and marks with schema_violation, not a crash", () => {
    const inlines: unknown[] = [{ text: "a", extra: null }, { text: "a", marks: [{ type: "bold", extra: null }] }, { type: "mention", attrs: { id: "x" }, extra: null }, { text: "a", marks: [{ type: "glow", attrs: null }] }];
    for (const inline of inlines) {
      for (const type of ["paragraph", "future"]) {
        let code = "ok";
        try {
          createState({ doc: { blocks: [{ id: "p", type, content: [inline] }] } as unknown as Doc });
        } catch (error) {
          code = (error as { code?: string }).code ?? String(error);
        }
        expect(code, `${type} ${JSON.stringify(inline)}`).toBe("schema_violation");
      }
    }
  });
  it("keeps the extra of a mark already on part of the range when the same mark is applied over all of it", () => {
    const all = { kind: "text" as const, anchor: { blockId: "p", offset: 0 }, head: { blockId: "p", offset: 4 } };
    const bold = { type: "bold", extra: { k: true } };
    let state = createState({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "ab", marks: [bold] }, { text: "cd" }] }] }, selection: all });
    expect(must(runCommand(state, "toggleMark", { type: "bold" }, ann)).state.doc.blocks[0]!.content).toEqual([{ text: "ab", marks: [bold] }, { text: "cd", marks: [{ type: "bold" }] }]);
    const link = { type: "link", attrs: { href: "https://x", rel2: "y" } };
    state = createState({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "ab", marks: [link] }, { text: "cd" }] }] }, selection: all });
    const linked = must(runCommand(state, "setMark", { type: "link", attrs: { href: "https://x" } }, ann)).state;
    expect(linked.doc.blocks[0]!.content).toEqual([{ text: "abcd", marks: [link] }]);
    expect(must(undo(linked, ann)).state.doc).toEqual(state.doc);
  });

  it("keeps a list's extra when an item is lifted or outdented out of the middle of it", () => {
    const at = (blockId: string) => ({ kind: "text" as const, anchor: { blockId, offset: 0 }, head: { blockId, offset: 0 } });
    const item = (id: string, children: Block[] = []) => ({ id, type: "list_item", children: [{ id: `${id}p`, type: "paragraph", content: [{ text: id }] }, ...children] });
    let state = createState({ doc: { blocks: [{ id: "l", type: "bullet_list", extra: { style: "v9" }, children: [item("i1"), item("i2")] }] }, selection: at("i1p") });
    state = must(runCommand(state, "toggleList", { type: "bullet_list" }, ann)).state;
    expect(state.doc.blocks.filter((b) => b.type === "bullet_list").map((b) => b.extra)).toEqual([{ style: "v9" }]);
    const nested: Block = { id: "n", type: "bullet_list", extra: { style: "v9" }, children: [item("j1"), item("j2")] };
    state = createState({ doc: { blocks: [{ id: "l", type: "bullet_list", children: [item("i1", [nested])] }] }, selection: at("j1p") });
    state = must(runCommand(state, "outdent", undefined, ann)).state;
    expect(block(state, "j1")!.children!.filter((b) => b.type === "bullet_list").map((b) => b.extra)).toEqual([{ style: "v9" }]);
  });

  it("treats only transactions applied with origin remote as remote, not addToHistory: false", () => {
    const state = open();
    const local = (ops: Operation[]) => applyTransaction(state, { ops, actor: { kind: "agent", id: "a" }, addToHistory: false });
    expect(codeOf(local([{ type: "insert_inline", blockId: "cp", offset: 0, inlines: [{ text: "x" }] }]))).toBe("read_only_content");
    expect(codeOf(local([{ type: "add_mark", blockId: "p2", from: 0, to: 1, mark: { type: "shine" } }]))).toBe("schema_violation");
    expect(codeOf(apply(state, [{ type: "insert_inline", blockId: "cp", offset: 0, inlines: [{ text: "x" }] }], { remote: true }))).toBe("ok");
  });

  it("can't add new extra names, or new names inside an unknown block, in local changes", () => {
    const state = open();
    const insert = (block: Block) => codeOf(apply(state, [{ type: "insert_block", parentId: null, index: 0, block }]));
    expect(insert({ id: "n", type: "paragraph", extra: { hidden: "x" }, content: [] })).toBe("schema_violation");
    expect(insert({ id: "n", type: "paragraph", content: [{ text: "a", extra: { hidden: "x" } }] })).toBe("schema_violation");
    expect(insert({ id: "n", type: "paragraph", content: [{ text: "a", marks: [{ type: "bold", extra: { hidden: "x" } }] }] })).toBe("schema_violation");
    expect(insert({ id: "n", type: "callout_v9", attrs: { anything: 1 }, children: [] })).toBe("schema_violation");
    expect(insert({ id: "n", type: "callout_v9", children: [{ id: "n1", type: "brand_new_type", content: [] }] })).toBe("schema_violation");
    expect(insert({ id: "n", type: "callout_v9", children: [{ id: "n1", type: "paragraph", content: [{ type: "quiz" }, { text: "a", marks: [{ type: "shine" }] }] }] })).toBe("schema_violation");
    expect(codeOf(apply(state, [{ type: "insert_inline", blockId: "p2", offset: 0, inlines: [{ text: "a", extra: { hidden: "x" } }] }]))).toBe("schema_violation");
    expect(codeOf(apply(state, [{ type: "add_mark", blockId: "p2", from: 0, to: 1, mark: { type: "bold", extra: { hidden: "x" } } }]))).toBe("schema_violation");
    expect(codeOf(apply(state, [{ type: "split_block", blockId: "p2", offset: 1, newBlockId: "n", newBlockExtra: { hidden: "x" } }]))).toBe("schema_violation");
    // Names the document already has may be copied: the whole unknown block, a run's or a mark's extra.
    expect(insert({ ...callout, id: "c2", children: [{ id: "cp2", type: "paragraph", content: [{ text: "inside" }] }] })).toBe("ok");
    expect(insert({ id: "n", type: "paragraph", extra: { lastEditor: "y" }, content: [{ text: "a", extra: { cid: 2 }, marks: [{ type: "bold", extra: { k: false } }] }] })).toBe("ok");
    expect(findUnknownContent(state.doc, defaultSchema).filter((item) => item.kind === "extra")).toEqual([
      { kind: "extra", name: "lastEditor", blockId: "p1", owner: "paragraph" },
      { kind: "extra", name: "cid", blockId: "p1", owner: "text" },
      { kind: "extra", name: "k", blockId: "p1", owner: "bold" },
    ]);
  });
  it("applies the attr size and plain-JSON limits to extra and to unknown attrs", () => {
    const wide: JsonValue = Array.from({ length: MAX_ATTR_VALUES + 1 }, () => 1);
    const where = (value: JsonValue): Doc[] => [
      { blocks: [{ id: "a", type: "paragraph", extra: { d: value }, content: [] }] },
      { blocks: [{ id: "a", type: "future", attrs: { d: value } }] },
      { blocks: [{ id: "a", type: "paragraph", content: [{ text: "x", extra: { d: value }, marks: [{ type: "glow", attrs: { d: value } }] }] }] },
      { blocks: [{ id: "a", type: "future", content: [{ type: "poll", extra: { d: value } }] }] },
    ];
    const codeFor = (doc: Doc) => codeOf(validateDoc(doc, defaultSchema));
    for (const doc of where(wide)) expect(codeFor(doc)).toBe("too_large");
    for (const doc of where(Number.NaN)) expect(codeFor(doc)).toBe("schema_violation");
  });
});

describe("Backspace after and Delete before a block of unknown type", () => {
  const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
  const unknownBlock = (): Block => structuredClone(callout);
  const at = (blockId: string, offset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });
  const editorOf = (blocks: Block[], selection: Selection) => createEditor({ doc: { blocks }, selection });
  const codeOfRun = (result: Result<unknown>) => (result.ok ? "ok" : `${result.error.code}: ${result.error.message}`);

  it("Backspace at the start of the block after it selects it whole, a second Backspace removes it, undo brings it back unchanged", () => {
    const blocks = [p("p1", "one"), unknownBlock(), p("p2", "two")];
    const editor = editorOf(blocks, at("p2", 0));
    expect(codeOfRun(editor.run("deleteBackward"))).toBe("ok");
    expect(editor.doc).toEqual({ blocks });
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["c"] });
    expect(codeOfRun(editor.run("deleteBackward"))).toBe("ok");
    expect(editor.doc.blocks.map((b) => b.id)).toEqual(["p1", "p2"]);
    // Back where the user was, as after Backspace removes an atom block.
    expect(editor.selection).toEqual(at("p2", 0));
    expect(codeOfRun(editor.run("undo"))).toBe("ok");
    expect(editor.doc).toEqual({ blocks });
    expect(editor.doc.blocks[1]).toEqual(callout);
  });

  it("a third Backspace joins the block with the one before, a third Delete pulls the next one in", () => {
    const back = editorOf([p("p1", "one"), unknownBlock(), p("p2", "two")], at("p2", 0));
    for (let i = 0; i < 3; i++) expect(codeOfRun(back.run("deleteBackward"))).toBe("ok");
    expect(back.doc.blocks).toEqual([p("p1", "onetwo")]);
    expect(back.selection).toEqual(at("p1", 3));
    const forward = editorOf([p("p1", "one"), unknownBlock(), p("p2", "two")], at("p1", 3));
    for (let i = 0; i < 3; i++) expect(codeOfRun(forward.run("deleteForward"))).toBe("ok");
    expect(forward.doc.blocks).toEqual([p("p1", "onetwo")]);
    expect(forward.selection).toEqual(at("p1", 3));
  });

  it("puts the caret after a removed block in text the user can edit, never inside another unknown block", () => {
    const ahead: Block = { id: "a", type: "callout_v9", children: [p("ap", "x")] };
    const embed: Block = { id: "e", type: "embed_v9" };
    const back = editorOf([ahead, embed, p("p2", "two")], at("p2", 0));
    expect(codeOfRun(back.run("deleteBackward"))).toBe("ok");
    expect(back.selection).toEqual({ kind: "blocks", blockIds: ["e"] });
    expect(codeOfRun(back.run("deleteBackward"))).toBe("ok");
    expect(back.selection).toEqual(at("p2", 0));
    expect(codeOfRun(back.run("insertText", { text: "!" }))).toBe("ok");

    const behind: Block = { id: "b", type: "callout_v9", children: [p("bp", "y")] };
    const forward = editorOf([p("p1", "one"), { id: "e", type: "embed_v9" }, behind], at("p1", 3));
    expect(codeOfRun(forward.run("deleteForward"))).toBe("ok");
    expect(codeOfRun(forward.run("deleteForward"))).toBe("ok");
    expect(forward.selection).toEqual(at("p1", 3));

    // Backspace with only unknown content after the removed block: back to the editable text before it.
    const tail = editorOf([p("p1", "one"), { id: "e", type: "embed_v9" }, structuredClone(behind)], { kind: "blocks", blockIds: ["e"] });
    expect(codeOfRun(tail.run("deleteBackward"))).toBe("ok");
    expect(tail.selection).toEqual(at("p1", 3));

    // deleteSelection of a selected block skips text inside unknown blocks too.
    const plain = editorOf([structuredClone(ahead), { id: "e", type: "embed_v9" }, p("p2", "two")], { kind: "blocks", blockIds: ["e"] });
    expect(codeOfRun(plain.run("deleteSelection"))).toBe("ok");
    expect(plain.selection).toEqual(at("p2", 0));
  });

  it("Delete at the end of the block before it selects it whole, a second Delete removes it, undo brings it back unchanged", () => {
    const blocks = [p("p1", "one"), unknownBlock(), p("p2", "two")];
    const editor = editorOf(blocks, at("p1", 3));
    expect(codeOfRun(editor.run("deleteForward"))).toBe("ok");
    expect(editor.doc).toEqual({ blocks });
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["c"] });
    expect(codeOfRun(editor.run("deleteForward"))).toBe("ok");
    expect(editor.doc.blocks.map((b) => b.id)).toEqual(["p1", "p2"]);
    expect(editor.selection).toEqual(at("p1", 3));
    expect(codeOfRun(editor.run("undo"))).toBe("ok");
    expect(editor.doc).toEqual({ blocks });
  });

  it("joinBackward and joinForward select it too", () => {
    const blocks = [p("p1", "one"), unknownBlock(), p("p2", "two")];
    const back = editorOf(blocks, at("p2", 0));
    expect(codeOfRun(back.run("joinBackward"))).toBe("ok");
    expect(back.selection).toEqual({ kind: "blocks", blockIds: ["c"] });
    const forward = editorOf(blocks, at("p1", 3));
    expect(codeOfRun(forward.run("joinForward"))).toBe("ok");
    expect(forward.selection).toEqual({ kind: "blocks", blockIds: ["c"] });
  });

  it("selects the outermost unknown block when unknown blocks are nested", () => {
    const outer: Block = { id: "o", type: "panel_v9", children: [{ id: "i", type: "callout_v9", children: [p("ip", "deep")] }] };
    const back = editorOf([p("p1", "one"), outer, p("p2", "two")], at("p2", 0));
    expect(codeOfRun(back.run("deleteBackward"))).toBe("ok");
    expect(back.selection).toEqual({ kind: "blocks", blockIds: ["o"] });
    const forward = editorOf([p("p1", "one"), structuredClone(outer), p("p2", "two")], at("p1", 3));
    expect(codeOfRun(forward.run("deleteForward"))).toBe("ok");
    expect(forward.selection).toEqual({ kind: "blocks", blockIds: ["o"] });
  });

  it("selects an unknown block with nothing inside", () => {
    const empty: Block = { id: "e", type: "embed_v9", attrs: { src: "x" } };
    const back = editorOf([p("p1", "one"), empty, p("p2", "two")], at("p2", 0));
    expect(codeOfRun(back.run("deleteBackward"))).toBe("ok");
    expect(back.selection).toEqual({ kind: "blocks", blockIds: ["e"] });
  });

  it("selects an unknown block that holds text of its own", () => {
    const textual: Block = { id: "f", type: "future_text", content: [{ text: "hi" }] };
    const back = editorOf([p("p1", "one"), textual, p("p2", "two")], at("p2", 0));
    expect(codeOfRun(back.run("deleteBackward"))).toBe("ok");
    expect(back.selection).toEqual({ kind: "blocks", blockIds: ["f"] });
    const forward = editorOf([p("p1", "one"), structuredClone(textual), p("p2", "two")], at("p1", 3));
    expect(codeOfRun(forward.run("deleteForward"))).toBe("ok");
    expect(forward.selection).toEqual({ kind: "blocks", blockIds: ["f"] });
  });

  it("works inside list items and containers", () => {
    // Inside one list item: the caret block follows the unknown block.
    const item = (id: string, children: Block[]): Block => ({ id, type: "list_item", children });
    const inItem = [{ id: "l", type: "bullet_list", children: [item("li", [unknownBlock(), p("lp", "two")])] }];
    const back = editorOf(structuredClone(inItem), at("lp", 0));
    expect(codeOfRun(back.run("deleteBackward"))).toBe("ok");
    expect(back.selection).toEqual({ kind: "blocks", blockIds: ["c"] });
    expect(codeOfRun(back.run("deleteBackward"))).toBe("ok");
    expect(back.doc.blocks).toEqual([{ id: "l", type: "bullet_list", children: [item("li", [p("lp", "two")])] }]);
    expect(codeOfRun(back.run("undo"))).toBe("ok");
    expect(back.doc.blocks).toEqual(inItem);

    // The unknown block ends the list before the caret block.
    const listBefore = [{ id: "l", type: "bullet_list", children: [item("li", [p("lp", "one"), unknownBlock()])] }, p("p2", "two")];
    const afterList = editorOf(structuredClone(listBefore), at("p2", 0));
    expect(codeOfRun(afterList.run("deleteBackward"))).toBe("ok");
    expect(afterList.selection).toEqual({ kind: "blocks", blockIds: ["c"] });

    // Delete at the end of an item's last block, the next item starts with the unknown block.
    const nextItem = [{ id: "l", type: "bullet_list", children: [item("li1", [p("lp", "one")]), item("li2", [unknownBlock(), p("lq", "x")])] }];
    const forward = editorOf(structuredClone(nextItem), at("lp", 3));
    expect(codeOfRun(forward.run("deleteForward"))).toBe("ok");
    expect(forward.selection).toEqual({ kind: "blocks", blockIds: ["c"] });
    expect(codeOfRun(forward.run("deleteForward"))).toBe("ok");
    expect(forward.doc.blocks).toEqual([{ id: "l", type: "bullet_list", children: [item("li1", [p("lp", "one")]), item("li2", [p("lq", "x")])] }]);
    expect(codeOfRun(forward.run("undo"))).toBe("ok");
    expect(forward.doc.blocks).toEqual(nextItem);

    // Delete at the end of the block before a blockquote that starts with the unknown block.
    const quote = [p("p1", "one"), { id: "q", type: "blockquote", children: [unknownBlock(), p("qp", "q")] }];
    const intoQuote = editorOf(structuredClone(quote), at("p1", 3));
    expect(codeOfRun(intoQuote.run("deleteForward"))).toBe("ok");
    expect(intoQuote.selection).toEqual({ kind: "blocks", blockIds: ["c"] });
  });

  it("leaves atom blocks removed in one step", () => {
    const rule: Block = { id: "hr", type: "horizontal_rule" };
    const back = editorOf([p("p1", "one"), rule, p("p2", "two")], at("p2", 0));
    expect(codeOfRun(back.run("deleteBackward"))).toBe("ok");
    expect(back.doc.blocks.map((b) => b.id)).toEqual(["p1", "p2"]);
  });
});
