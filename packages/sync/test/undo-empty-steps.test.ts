// Undo and redo when others removed everything a step had changed: there is nothing to take back, so the
// press goes on to the step before it (#1287). In one editor that hears the other person's edits, and in two synced ones.
import { describe, expect, it } from "vitest";
import { createEditor, textBlocks, type Actor, type Block, type Editor, type Operation, type Selection } from "@molat/engine";
import { Pair } from "./support/editor-pair.ts";

const line = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const start = [line("eggs", "Eggs"), line("milk", "Buy milk"), line("tea", "Tea")];

/** Ann's editor, and how the other person edits the same document. */
interface Shared {
  readonly ann: Editor;
  ben(...ops: Operation[]): void;
}

function inOneEditor(): Shared {
  let time = 0;
  const ann = createEditor({ doc: { blocks: start }, now: () => (time += 5000) });
  const actor: Actor = { kind: "user", id: "ben" };
  return { ann, ben: (...ops) => void expect(ann.apply({ ops, actor }).ok).toBe(true) };
}

function inTwoEditors(): Shared {
  const pair = new Pair(start);
  const [ann, ben] = pair.sides.map(({ editor }) => editor) as [Editor, Editor];
  ann.subscribe(() => queueMicrotask(() => pair.settle()));
  return {
    ann,
    ben: (...ops) => {
      pair.settle();
      expect(ben.apply({ ops, actor: ben.actor }).ok).toBe(true);
      pair.settle();
    },
  };
}

const at = (blockId: string, from: number, to = from): Selection => ({ kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } });
const select = ({ ann }: Shared, selection: Selection) => ann.apply({ ops: [], actor: ann.actor, selectionAfter: selection });
/** Ann runs a command with this selection. */
function run(shared: Shared, selection: Selection, command: string, args?: Record<string, unknown>): void {
  select(shared, selection);
  expect(shared.ann.run(command, args).ok).toBe(true);
}
const type = (shared: Shared, blockId: string, offset: number, text: string) => run(shared, at(blockId, offset), "insertText", { text });
const shown = ({ ann }: Shared) => [...textBlocks(ann.doc)].map(({ type: kind, content }) => `${kind === "heading" ? "# " : ""}${content!.map((inline) => ("text" in inline ? (inline.marks?.some((mark) => mark.type === "bold") ? `*${inline.text}*` : inline.text) : "@")).join("")}`).join(" / ");
const insert = (blockId: string, offset: number, text: string): Operation => ({ type: "insert_inline", blockId, offset, inlines: [{ text }] });
const remove = (blockId: string, offset: number, length: number): Operation => ({ type: "remove_inline", blockId, offset, length });

describe.each([
  ["one editor", inOneEditor],
  ["two synced editors", inTwoEditors],
])("a step with nothing left of it, in %s", (_, open) => {
  /** Ann's three kinds of steps on what Ben takes away afterwards. */
  const emptied: readonly { what: string; make: (shared: Shared) => void }[] = [
    {
      what: "bold on text Ben typed and took back",
      make: (shared) => {
        shared.ben(insert("milk", 0, "new "));
        run(shared, at("milk", 0, 4), "toggleMark", { type: "bold" });
        shared.ben(remove("milk", 0, 4));
      },
    },
    {
      what: "typing that Ben deleted",
      make: (shared) => {
        type(shared, "milk", 0, "do ");
        shared.ben(remove("milk", 0, 3));
      },
    },
    {
      what: "a heading in a line that Ben removed",
      make: (shared) => {
        shared.ben({ type: "insert_block", parentId: null, index: 3, block: line("extra", "Extra") });
        run(shared, at("extra", 0), "setBlockType", { type: "heading", attrs: { level: 1 } });
        shared.ben({ type: "remove_block", blockId: "extra" });
      },
    },
  ];

  it.each(emptied)("undoes the step before it in the same press: $what", ({ make }) => {
    const shared = open();
    type(shared, "eggs", 4, "!");
    make(shared);
    expect(shown(shared)).toBe("Eggs! / Buy milk / Tea");
    expect(shared.ann.run("undo").ok).toBe(true);
    expect(shown(shared)).toBe("Eggs / Buy milk / Tea");
    expect(shared.ann.can("undo")).toBe(false);
  });

  it("goes past several of them, and redo ends where it began without them, with the selection", () => {
    const shared = open();
    type(shared, "eggs", 4, "!");
    for (const { make } of emptied) make(shared);
    type(shared, "tea", 3, "?");
    const { selection } = shared.ann;
    expect(shared.ann.run("undo").ok).toBe(true);
    expect(shown(shared)).toBe("Eggs! / Buy milk / Tea");
    expect(shared.ann.run("undo").ok).toBe(true);
    expect(shown(shared)).toBe("Eggs / Buy milk / Tea");
    expect(shared.ann.selection).toEqual(at("eggs", 4));
    for (const _press of [1, 2]) expect(shared.ann.run("redo").ok).toBe(true);
    expect(shown(shared)).toBe("Eggs! / Buy milk / Tea?");
    expect(shared.ann.selection).toEqual(selection);
    expect(shared.ann.can("redo")).toBe(false);
  });

  it("redoes the step after it in the same press", () => {
    const shared = open();
    shared.ben(insert("milk", 0, "new "));
    run(shared, at("milk", 0, 4), "toggleMark", { type: "bold" });
    type(shared, "eggs", 4, "!");
    for (const _press of [1, 2]) expect(shared.ann.run("undo").ok).toBe(true);
    shared.ben(remove("milk", 0, 4));
    expect(shared.ann.run("redo").ok).toBe(true);
    expect(shown(shared)).toBe("Eggs! / Buy milk / Tea");
    expect(shared.ann.can("redo")).toBe(false);
  });

  it("says there is nothing to undo when only such steps are left, once", () => {
    const shared = open();
    for (const { make } of emptied) make(shared);
    const before = shown(shared);
    expect(shared.ann.can("undo")).toBe(true);
    let heard = 0;
    shared.ann.subscribe(({ docChanged }) => {
      expect(docChanged).toBe(false);
      heard++;
    });
    const result = shared.ann.run("undo");
    expect(result.ok ? null : result.error.code).toBe("nothing_to_undo");
    expect(shown(shared)).toBe(before);
    expect(shared.ann.can("undo")).toBe(false);
    expect(heard).toBe(1);
  });

  it("still undoes what is left of a step", () => {
    const shared = open();
    type(shared, "eggs", 4, "!");
    run(shared, at("milk", 0, 8), "toggleMark", { type: "bold" });
    shared.ben(remove("milk", 0, 4));
    expect(shared.ann.run("undo").ok).toBe(true);
    expect(shown(shared)).toBe("Eggs! / milk / Tea");
  });

  it.each([
    { what: "deleted text", make: (shared: Shared) => run(shared, at("milk", 0, 4), "deleteBackward"), gone: "milk" },
    { what: "typed over text", make: (shared: Shared) => run(shared, at("milk", 0, 4), "insertText", { text: "Get " }), gone: "milk" },
    { what: "moved a line", make: ({ ann }: Shared) => ann.apply({ ops: [{ type: "move_block", blockId: "milk", parentId: null, index: 2 }], actor: ann.actor }), gone: "milk" },
  ])("still refuses a step that $what when its line is gone, and leaves the step before it", ({ make, gone }) => {
    const shared = open();
    type(shared, "eggs", 4, "!");
    make(shared);
    shared.ben({ type: "remove_block", blockId: gone });
    const result = shared.ann.run("undo");
    expect(result.ok ? null : result.error.code).toBe("undo_conflict");
    expect(shown(shared)).toBe("Eggs! / Tea");
    expect(shared.ann.run("undo").ok).toBe(true);
    expect(shown(shared)).toBe("Eggs / Tea");
  });

  it("still refuses typing that someone's pasted list took along to a line of its own", () => {
    const shared = open();
    const items = (id: string, text: string): Block => ({ id, type: "bullet_list", children: [{ id: `${id}-item`, type: "list_item", children: [line(`${id}-line`, text)] }] });
    shared.ben({ type: "insert_block", parentId: null, index: 3, block: items("list", "Bread") });
    type(shared, "eggs", 4, "!");
    type(shared, "list-line", 0, "Rye ");
    const rest = { id: "rest", type: "list_item", children: [line("rest-line", "Rye Bread")] };
    shared.ben(remove("list-line", 0, 9), { type: "insert_block", parentId: "list", index: 1, block: items("new", "Jam").children![0]! }, { type: "insert_block", parentId: "list", index: 2, block: rest });
    const before = "Eggs! / Buy milk / Tea /  / Jam / Rye Bread";
    expect(shown(shared)).toBe(before);
    const result = shared.ann.run("undo");
    expect(result.ok ? null : result.error.code).toBe("undo_conflict");
    expect(shown(shared)).toBe(before);
  });

  it("still refuses a suggested deletion that someone accepted", () => {
    const shared = open();
    type(shared, "eggs", 4, "!");
    shared.ann.run("setSuggesting", { on: true });
    run(shared, at("milk", 0, 4), "deleteBackward");
    shared.ann.run("setSuggesting", { on: false });
    shared.ben(remove("milk", 0, 4));
    const result = shared.ann.run("undo");
    expect(result.ok ? null : result.error.code).toBe("undo_conflict");
    expect(shown(shared)).toBe("Eggs! / milk / Tea");
  });
});
