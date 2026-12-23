import { describe, expect, it } from "vitest";
import { createEditor, createSchema, createState, defaultSchemaSpec, findBlock } from "../src/index.ts";
import type { Block, Doc, Editor, EditorChange, Inline, Operation } from "../src/index.ts";
import { parse, render } from "./doc-text.ts";

describe("createEditor", () => {
  it("runs commands, reports changes and keeps version in step", () => {
    const { doc, selection } = parse("<p>a|</p>");
    let clock = 0;
    const editor = createEditor({ doc, ...(selection ? { selection } : {}), now: () => clock });
    const changes: EditorChange[] = [];
    const stop = editor.subscribe((change) => changes.push(change));

    expect(editor.run("insertText", { text: "b" })).toEqual({ ok: true, value: undefined });
    expect(editor.command("toggleMark", { type: "bold" }).ok).toBe(true);
    expect(editor.isActive("bold")).toBe(true);
    expect(editor.activeMarks()).toEqual([{ type: "bold" }]);
    expect(render(editor.doc, editor.selection)).toBe("<p>ab|</p>");
    expect(editor.version).toBe(2);
    expect(changes.map((change) => [change.docChanged, change.selectionChanged])).toEqual([
      [true, true],
      [false, false],
    ]);
    expect(changes[0]!.actor).toEqual({ kind: "user", id: "local" });

    clock = 1000;
    expect(editor.can("undo")).toBe(true);
    editor.run("undo");
    expect(render(editor.doc, editor.selection)).toBe("<p>a|</p>");
    stop();
    editor.run("redo");
    expect(changes).toHaveLength(3);
  });

  it("apply returns the filled-in transaction", () => {
    const { doc } = parse("<p>abc</p>");
    const editor = createEditor({ doc });
    const result = editor.apply({ ops: [{ type: "remove_inline", blockId: "b1", offset: 0, length: 2 }], actor: { kind: "agent", id: "a" } });
    expect(result.ok && result.value.ops[0]).toEqual({ type: "remove_inline", blockId: "b1", offset: 0, length: 2, removed: [{ text: "ab" }] });
  });

  it("applyRemote applies another replica's transaction with origin remote: edits inside unknown content pass, the same edits through apply are refused", () => {
    const doc: Doc = {
      blocks: [
        { id: "c", type: "callout_v9", children: [{ id: "cp", type: "paragraph", content: [{ text: "inside" }] }] },
        { id: "p", type: "paragraph", content: [{ text: "end" }] },
      ],
    };
    const editor = createEditor({ doc });
    const changes: EditorChange[] = [];
    editor.subscribe((change) => changes.push(change));
    const peer = { kind: "system", id: "sync" } as const;
    const edit = { ops: [{ type: "insert_inline", blockId: "cp", offset: 0, inlines: [{ text: "remote " }] }], actor: peer, addToHistory: false } as const;

    const local = editor.apply(edit);
    expect(local.ok ? "ok" : local.error.code).toBe("read_only_content");
    expect(changes).toEqual([]);

    const remote = editor.applyRemote(edit);
    expect(remote.ok).toBe(true);
    expect(findBlock(editor.doc, "cp")!.content).toEqual([{ text: "remote inside" }]);
    expect(changes.map((change) => [change.docChanged, change.actor, change.isRemote])).toEqual([[true, peer, true]]);
    expect(editor.version).toBe(1);
    editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "x" }] }], actor: peer });
    expect(changes.at(-1)!.isRemote).toBeUndefined();
  });

  it("isActive finds block types through ancestors and attrs", () => {
    const { doc, selection } = parse("<ul><li><h2>a|</h2></li></ul>");
    const editor = createEditor({ doc, ...(selection ? { selection } : {}) });
    expect(editor.isActive("bullet_list")).toBe(true);
    expect(editor.isActive("heading", { level: 2 })).toBe(true);
    expect(editor.isActive("heading", { level: 1 })).toBe(false);
    expect(editor.isActive("ordered_list")).toBe(false);
  });

  it("has no screen: rectOf is null and focus does nothing", () => {
    const editor = createEditor();
    expect(editor.rectOf(editor.selection)).toBeNull();
    expect(() => editor.focus()).not.toThrow();
    expect(editor.doc.blocks).toHaveLength(1);
  });

  it("a throwing listener does not stop the others; the error reaches the caller after the change is applied", () => {
    const editor = createEditor();
    let called = false;
    editor.subscribe(() => {
      throw new Error("listener failed");
    });
    editor.subscribe(() => {
      called = true;
    });
    expect(() => editor.run("insertText", { text: "x" })).toThrow("listener failed");
    expect(called).toBe(true);
    expect(render(editor.doc)).toBe("<p>x</p>");
  });

  it("delivers changes in commit order: a change made by a listener reaches every listener after the change it replies to", () => {
    const editor = createEditor({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "ab" }] }] } });
    const heard: string[][] = [[], []];
    const insertedText = (change: EditorChange) => change.transaction.ops.map((op) => (op.type === "insert_inline" ? op.inlines.map((inline) => ("text" in inline ? inline.text : "")).join("") : op.type)).join();
    let replied = false;
    editor.subscribe((change) => {
      heard[0]!.push(insertedText(change));
      if (replied) return;
      replied = true;
      expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 3, inlines: [{ text: "!" }] }], actor: editor.actor }).ok).toBe(true);
      // The reply is applied at once, though listeners hear it later.
      expect(render(editor.doc)).toBe("<p>abc!</p>");
    });
    editor.subscribe((change) => {
      heard[1]!.push(insertedText(change));
    });
    expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 2, inlines: [{ text: "c" }] }], actor: editor.actor }).ok).toBe(true);
    expect(heard).toEqual([["c", "!"], ["c", "!"]]);
  });

  it("a listener throwing on a queued change does not stop delivery; the nested apply succeeds, the error reaches the outermost caller and the next apply delivers normally", () => {
    const editor = createEditor({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "ab" }] }] } });
    const insertedText = (change: EditorChange) => change.transaction.ops.map((op) => (op.type === "insert_inline" ? op.inlines.map((inline) => ("text" in inline ? inline.text : "")).join("") : op.type)).join();
    const insert = (offset: number, text: string) => editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset, inlines: [{ text }] }], actor: editor.actor });
    const heard: string[] = [];
    let nested: ReturnType<typeof insert> | undefined;
    let threwInsideReply = false;
    editor.subscribe(() => {
      if (nested) return;
      try {
        nested = insert(3, "!");
      } catch {
        threwInsideReply = true;
      }
    });
    editor.subscribe((change) => {
      if (insertedText(change) === "!") throw new Error("on reply");
    });
    editor.subscribe((change) => {
      heard.push(insertedText(change));
    });

    expect(() => insert(2, "c")).toThrow("on reply");
    expect(nested?.ok).toBe(true);
    expect(threwInsideReply).toBe(false);
    // Delivery went on past the throwing listener, to the reply and to the listener after it.
    expect(heard).toEqual(["c", "!"]);
    expect(render(editor.doc)).toBe("<p>abc!</p>");

    // The queue was cleared: the next apply is heard once, with nothing left over.
    expect(insert(4, "z").ok).toBe(true);
    expect(heard).toEqual(["c", "!", "z"]);
  });
});

describe("schema and state errors", () => {
  it("createSchema explains what is wrong", () => {
    expect(() => createSchema({ ...defaultSchemaSpec, defaultBlock: "bullet_list" })).toThrow(/not a text block/);
    expect(() => createSchema({ ...defaultSchemaSpec, topLevel: ["paragraph", "nope"] })).toThrow(/unknown block type "nope"/);
    try {
      createSchema({ ...defaultSchemaSpec, marks: { ...defaultSchemaSpec.marks, bold: { excludes: ["ghost"] } } });
    } catch (error) {
      expect((error as { code: string }).code).toBe("invalid_schema");
      expect((error as { fix: string }).fix).toContain("ghost");
    }
  });

  it("createState rejects invalid documents with a fix", () => {
    const bad = (doc: Doc) => () => createState({ doc });
    expect(bad({ blocks: [] })).toThrow(/no blocks/);
    expect(bad({ blocks: [{ id: "a", type: "list_item", children: [{ id: "b", type: "paragraph", content: [] }] }] })).toThrow(/not allowed in the top level/);
    // A mark the schema doesn't know is kept, not refused (see unknown-content.test.ts).
    expect(bad({ blocks: [{ id: "a", type: "paragraph", content: [{ text: "x", marks: [{ type: "glow" }] }] }] })).not.toThrow();
    expect(bad({ blocks: [{ id: "a", type: "image" }] })).toThrow(/required attr "src"/);
    expect(bad({ blocks: [{ id: "$a", type: "paragraph", content: [] }] })).toThrow(/not valid/);
    expect(bad({ blocks: [{ id: "a", type: "paragraph", content: [] }, { id: "a", type: "paragraph", content: [] }] })).toThrow(/appears twice/);
    expect(bad({ blocks: [{ id: "a", type: "code_block", content: [{ text: "x", marks: [{ type: "bold" }] }] }] })).toThrow(/not allowed in a code_block/);
    expect(bad({ blocks: [{ id: "a", type: "paragraph", content: [{ text: "x", marks: [{ type: "code" }, { type: "bold" }] }] }] })).toThrow(/cannot be on the same text/);
  });

  it("createState rejects a doc of the wrong shape with a code", () => {
    for (const doc of [{ blocks: null }, null, { blocks: [null] }, { blocks: [{ id: "a", type: "paragraph", content: "text" }] }]) {
      let error: unknown;
      try {
        createState({ doc: doc as unknown as Doc });
      } catch (caught) {
        error = caught;
      }
      expect((error as { code?: string }).code, JSON.stringify(doc)).toBe("schema_violation");
    }
  });

  it("normalizes runs on load", () => {
    const state = createState({ doc: { blocks: [{ id: "a", type: "paragraph", attrs: {}, content: [{ text: "a" }, { text: "" }, { text: "b", marks: [] }] }] } });
    expect(state.doc.blocks[0]).toEqual({ id: "a", type: "paragraph", content: [{ text: "ab" }] });
  });
});

describe("performance", () => {
  it("typing in a 20k-block document stays fast", () => {
    const blocks: Block[] = [];
    for (let i = 0; i < 20_000; i++) blocks.push({ id: `p${i}`, type: "paragraph", content: [{ text: `Paragraph ${i} with some words in it.` }] });
    const middle = { blockId: "p10000", offset: 5 };
    const editor = createEditor({ doc: { blocks }, selection: { kind: "text", anchor: middle, head: middle } });
    const times: number[] = [];
    for (let i = 0; i < 300; i++) {
      const start = performance.now();
      editor.run("insertText", { text: "x" });
      if (i % 30 === 29) editor.run("splitBlock");
      editor.can("toggleMark", { type: "bold" });
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95)]!;
    expect(findBlock(editor.doc, "p10000")).toBeDefined();
    // Generous bound for CI machines; locally this is well under 1 ms.
    expect(p95).toBeLessThan(8);
  });
});

describe("run with ops before the command", () => {
  /** "Plan /h2" typed by the editor's actor, with the caret after it, then the "/h2" removal the slash menu applies first. */
  function typedQuery(actor?: { kind: "user"; id: string }) {
    let clock = 0;
    const editor = createEditor({ doc: { blocks: [{ id: "p", type: "paragraph", content: [] }] }, selection: caretAt("p", 0), now: () => (clock += 1000), ...(actor ? { actor } : {}) });
    editor.run("insertText", { text: "Plan /h2" });
    const removal = { ops: [{ type: "remove_inline" as const, blockId: "p", offset: 5, length: 3 }], selectionAfter: caretAt("p", 5) };
    return { editor, removal };
  }

  function caretAt(blockId: string, offset: number) {
    return { kind: "text" as const, anchor: { blockId, offset }, head: { blockId, offset } };
  }

  it("applies them and the command as one transaction and one undo step, which brings back the typed text and the caret", () => {
    const { editor, removal } = typedQuery();
    const changes: EditorChange[] = [];
    editor.subscribe((change) => changes.push(change));
    expect(editor.run("setBlockType", { type: "heading", attrs: { level: 2 } }, { before: removal }).ok).toBe(true);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.transaction.ops.map((op) => op.type)).toEqual(["remove_inline", "set_block"]);
    expect(editor.doc.blocks[0]).toMatchObject({ type: "heading", attrs: { level: 2 }, content: [{ text: "Plan " }] });
    expect(editor.selection).toEqual(caretAt("p", 5));

    editor.run("undo");
    expect(editor.doc.blocks[0]).toMatchObject({ type: "paragraph", content: [{ text: "Plan /h2" }] });
    expect(editor.selection).toEqual(caretAt("p", 8));
    editor.run("redo");
    expect(editor.doc.blocks[0]).toMatchObject({ type: "heading", content: [{ text: "Plan " }] });
  });

  it("lets a block atom replace the block the removal left empty, still as one undo step", () => {
    const editor = createEditor({ doc: { blocks: [{ id: "p", type: "paragraph", content: [] }] }, selection: { kind: "text", anchor: { blockId: "p", offset: 0 }, head: { blockId: "p", offset: 0 } }, now: () => 0 });
    editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "/" }] }], actor: editor.actor, selectionAfter: caretAt("p", 1) });
    const removal = { ops: [{ type: "remove_inline" as const, blockId: "p", offset: 0, length: 1 }], selectionAfter: caretAt("p", 0) };
    expect(editor.run("insertAtom", { type: "horizontal_rule" }, { before: removal }).ok).toBe(true);
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["horizontal_rule", "paragraph"]);
    editor.run("undo");
    expect(editor.doc.blocks).toEqual([{ id: "p", type: "paragraph", content: [{ text: "/" }] }]);
  });

  it("gives a custom block's command the doc after them, and records both as one undo step", async () => {
    const { defineBlock, findPlace, ok } = await import("../src/index.ts");
    const seen: string[] = [];
    const poll = defineBlock({
      type: "poll",
      spec: { kind: "atom" },
      commands: {
        insertPoll: (context) => {
          seen.push(JSON.stringify(context.doc.blocks[0]!.content));
          if (context.selection.kind !== "text") throw new Error("no caret");
          const place = findPlace(context.doc, context.selection.head.blockId)!;
          return ok({ ops: [{ type: "insert_block", parentId: place.parentId, index: place.index + 1, block: { id: context.createBlockId(), type: "poll" } }] });
        },
      },
    });
    let clock = 0;
    const editor = createEditor({ blocks: [poll], doc: { blocks: [{ id: "p", type: "paragraph", content: [] }] }, selection: caretAt("p", 0), now: () => (clock += 1000) });
    editor.run("insertText", { text: "Q /poll" });
    const removal = { ops: [{ type: "remove_inline" as const, blockId: "p", offset: 2, length: 5 }], selectionAfter: caretAt("p", 2) };
    expect(editor.run("insertPoll", {}, { before: removal }).ok).toBe(true);
    expect(seen).toEqual([JSON.stringify([{ text: "Q " }])]);
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph", "poll"]);
    editor.run("undo");
    expect(editor.doc.blocks).toEqual([{ id: "p", type: "paragraph", content: [{ text: "Q /poll" }] }]);
  });

  it("undoes the step in place after a remote edit in the same block", () => {
    const { editor, removal } = typedQuery();
    editor.run("setBlockType", { type: "heading", attrs: { level: 2 } }, { before: removal });
    expect(editor.applyRemote({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: ">> " }] }], actor: { kind: "system", id: "sync" }, addToHistory: false }).ok).toBe(true);
    editor.run("undo");
    expect(editor.doc.blocks[0]).toMatchObject({ type: "paragraph", content: [{ text: ">> Plan /h2" }] });
    expect(editor.selection).toEqual(caretAt("p", 11));
  });

  it("changes nothing when an op before the command or the command fails", () => {
    const { editor, removal } = typedQuery();
    const doc = editor.doc;
    const bad = editor.run("setBlockType", { type: "heading", attrs: { level: 2 } }, { before: { ops: [{ type: "remove_inline", blockId: "p", offset: 5, length: 99 }] } });
    expect(bad.ok ? "ok" : bad.error.details?.beforeOpIndex).toBe(0);
    const badCaret = editor.run("setBlockType", { type: "heading", attrs: { level: 2 } }, { before: { ...removal, selectionAfter: caretAt("gone", 0) } });
    expect(badCaret.ok).toBe(false);
    const refused = editor.run("setBlockType", { type: "bullet_list" }, { before: removal });
    expect(refused.ok ? "ok" : refused.error.code).toBe("invalid_arguments");
    const notOps = editor.run("setBlockType", { type: "heading", attrs: { level: 2 } }, { before: { ops: "nope" } as never });
    expect(notOps.ok ? "ok" : notOps.error.code).toBe("invalid_arguments");
    expect(editor.doc).toBe(doc);
    expect(editor.can("undo")).toBe(true);
  });

  it("refuses them for undo and redo", () => {
    const { editor, removal } = typedQuery();
    for (const name of ["undo", "redo"]) {
      const result = editor.run(name, undefined, { before: removal });
      expect(result.ok ? "ok" : result.error.code).toBe("invalid_arguments");
    }
    expect(editor.doc.blocks[0]).toMatchObject({ content: [{ text: "Plan /h2" }] });
  });

  it("attributes the step to the editor's actor: another actor's undo leaves it, the editor's undo takes it back", async () => {
    const { undo } = await import("../src/index.ts");
    const ana = { kind: "user" as const, id: "ana" };
    const { editor, removal } = typedQuery(ana);
    expect(editor.actor).toEqual(ana);
    const changes: EditorChange[] = [];
    editor.subscribe((change) => changes.push(change));
    editor.run("setBlockType", { type: "heading", attrs: { level: 2 } }, { before: removal });
    expect(changes.map((change) => change.actor)).toEqual([ana]);
    const ben = undo(editor.state, { kind: "user", id: "ben" });
    expect(ben.ok ? "undone" : ben.error.code).toBe("nothing_to_undo");
    editor.run("undo");
    expect(editor.doc.blocks[0]).toMatchObject({ type: "paragraph", content: [{ text: "Plan /h2" }] });
  });
});

describe("an undo or redo step the document can't take any more", () => {
  const user = { kind: "user", id: "ann" } as const;
  const peer = { kind: "user", id: "bo" } as const;
  const start = (content: Inline[]): Editor => createEditor({ doc: { blocks: [{ id: "x", type: "paragraph", content }, { id: "y", type: "paragraph", content: [{ text: "end" }] }] }, actor: user });
  const textOf = (editor: Editor, id: string): string => (findBlock(editor.doc, id)!.content ?? []).map((inline) => ("text" in inline ? inline.text : "?")).join("");
  const run = (editor: Editor, ...ops: Operation[]): void => expect(editor.apply({ ops, actor: user })).toMatchObject({ ok: true });
  const toCode: Operation = { type: "set_block", blockId: "x", blockType: "code_block", attrs: {} };

  it("is dropped when undone, so the steps before it still undo", () => {
    const editor = start([{ text: "one", marks: [{ type: "bold" }] }]);
    run(editor, { type: "insert_inline", blockId: "y", offset: 3, inlines: [{ text: "!" }] });
    run(editor, { type: "remove_mark", blockId: "x", from: 0, to: 3, markType: "bold" });
    expect(editor.applyRemote({ ops: [toCode], actor: peer, addToHistory: false })).toMatchObject({ ok: true });
    expect(editor.run("undo")).toMatchObject({ ok: false, error: { code: "schema_violation" } });
    expect(editor.run("undo")).toMatchObject({ ok: true });
    expect([textOf(editor, "x"), textOf(editor, "y")]).toEqual(["one", "end"]);
    expect(editor.can("undo")).toBe(false);
  });

  it("is dropped when redone, so the steps after it still redo", () => {
    const editor = start([{ text: "one" }]);
    run(editor, { type: "add_mark", blockId: "x", from: 0, to: 3, mark: { type: "bold" } });
    run(editor, { type: "insert_inline", blockId: "y", offset: 3, inlines: [{ text: "!" }] });
    expect([editor.run("undo").ok, editor.run("undo").ok]).toEqual([true, true]);
    expect(editor.applyRemote({ ops: [toCode], actor: peer, addToHistory: false })).toMatchObject({ ok: true });
    expect(editor.run("redo")).toMatchObject({ ok: false, error: { code: "schema_violation" } });
    expect(editor.run("redo")).toMatchObject({ ok: true });
    expect(textOf(editor, "y")).toBe("end!");
  });
});

describe("a container that loses its last child in a transaction (#897)", () => {
  const actor = { kind: "user", id: "me" } as const;
  const doc: Doc = {
    blocks: [
      { id: "a", type: "paragraph", content: [{ text: "one" }] },
      { id: "q", type: "blockquote", children: [{ id: "q1", type: "paragraph", content: [{ text: "quoted" }] }] },
    ],
  };

  it.each<[string, Block]>([
    ["a text block", { id: "q", type: "paragraph", content: [{ text: "new" }] }],
    ["an atom block", { id: "q", type: "image", attrs: { src: "https://example.com/a.png" } }],
  ])("can come back under its id as %s, also through undo and redo", (_name, block) => {
    const editor = createEditor({ doc, actor });
    const ops: Operation[] = [
      { type: "remove_block", blockId: "q1" },
      { type: "remove_block", blockId: "q" },
      { type: "insert_block", parentId: null, index: 1, block },
    ];
    expect(editor.apply({ ops, actor })).toMatchObject({ ok: true });
    expect(editor.doc.blocks).toEqual([doc.blocks[0], block]);
    expect(editor.run("undo")).toMatchObject({ ok: true });
    expect(editor.doc).toEqual(doc);
    expect(editor.run("redo")).toMatchObject({ ok: true });
    expect(editor.doc.blocks).toEqual([doc.blocks[0], block]);
  });

  it("is still refused when it stays, or comes back, with no children", () => {
    const editor = createEditor({ doc, actor });
    const removed: Operation = { type: "remove_block", blockId: "q1" };
    const back: Operation[] = [{ type: "remove_block", blockId: "q" }, { type: "insert_block", parentId: null, index: 1, block: { id: "q", type: "blockquote", children: [] } }];
    for (const ops of [[removed], [removed, ...back]]) expect(editor.apply({ ops, actor })).toMatchObject({ ok: false, error: { code: "schema_violation" } });
    expect(editor.doc).toEqual(doc);
  });
});
