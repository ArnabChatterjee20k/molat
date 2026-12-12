import { describe, expect, it } from "vitest";
import { applyTransaction, createState, defaultSchema, findUnknownContent, MAX_ATTR_NESTING, redo, runCommand, undo, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc, EditorState, JsonValue, Operation, Result } from "../src/index.ts";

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
  applyTransaction(state, { ops, actor: options.remote ? peer : ann, ...(options.remote ? { addToHistory: false } : {}) });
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
      { kind: "mark", name: "glow", blockId: "p1" },
      { kind: "atom", name: "poll", blockId: "p1" },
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

  it("can't be added by local changes, but typing carries on an unknown mark already there", () => {
    const state = open();
    expect(codeOf(apply(state, [{ type: "insert_block", parentId: null, index: 0, block: { id: "n", type: "callout_v9", content: [] } }]))).toBe("schema_violation");
    expect(codeOf(apply(state, [{ type: "add_mark", blockId: "p2", from: 0, to: 1, mark: { type: "glow" } }]))).toBe("schema_violation");
    expect(codeOf(apply(state, [{ type: "insert_inline", blockId: "p2", offset: 0, inlines: [{ type: "poll" }] }]))).toBe("schema_violation");
    expect(codeOf(apply(state, [{ type: "set_block", blockId: "p2", attrs: { align: "left" } }]))).toBe("schema_violation");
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
});
