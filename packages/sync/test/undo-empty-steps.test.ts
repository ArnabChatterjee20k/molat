// Undo and redo when others removed everything a step had changed: there is nothing to take back, so the
// press goes on to the step before it (#1287). In one editor that hears the other person's edits, and in two synced ones.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { contentText, createEditor, findBlock, sliceContent, textBlocks, type Actor, type Block, type Editor, type Operation, type Selection } from "@molat/engine";
import { historyOf, logRange } from "../../engine/src/history.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { Pair } from "./support/editor-pair.ts";

const line = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const items = (id: string, ...texts: string[]): Block => ({ id, type: "bullet_list", children: texts.map((text, i) => ({ id: `${id}-item${i}`, type: "list_item", children: [line(`${id}-line${i}`, text)] })) });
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
/** The lines, with bold as `*text*` and links as `[text]`. */
const shown = ({ ann }: Shared) =>
  [...textBlocks(ann.doc)].map(({ type: kind, content }) => `${kind === "heading" ? "# " : ""}${content!.map((inline) => {
    const text = "text" in inline ? inline.text : "@";
    const mark = inline.marks?.[0]?.type;
    return mark === "bold" ? `*${text}*` : mark === "link" ? `[${text}]` : text;
  }).join("")}`).join(" / ");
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
      what: "a link in a line that Ben removed",
      make: (shared) => {
        shared.ben({ type: "insert_block", parentId: null, index: 3, block: line("extra", "Extra") });
        run(shared, at("extra", 0, 5), "toggleMark", { type: "link", attrs: { href: "https://example.com" } });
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

  /** Ben pastes a list with "Jam" into Ann's list item, which puts the rest of its line in an item of its own. */
  const pasteJam = (shared: Shared, offset: number) => {
    const content = findBlock(shared.ann.doc, "list-line0")!.content!;
    const { length } = contentText(content);
    const rest: Block = { id: "rest", type: "list_item", children: [{ id: "rest-line", type: "paragraph", content: sliceContent(content, offset, length) }] };
    shared.ben(remove("list-line0", offset, length - offset), { type: "insert_block", parentId: "list", index: 1, block: items("new", "Jam").children![0]! }, { type: "insert_block", parentId: "list", index: 2, block: rest });
  };
  it.each([
    { what: "typing", offset: 0, make: (shared: Shared) => type(shared, "list-line0", 0, "Rye "), left: " / Jam / Rye Brown bread" },
    { what: "a bold", offset: 0, make: (shared: Shared) => run(shared, at("list-line0", 0, 5), "toggleMark", { type: "bold" }), left: " / Jam / *Brown* bread" },
    { what: "a bold, from inside the line,", offset: 3, make: (shared: Shared) => run(shared, at("list-line0", 6, 11), "toggleMark", { type: "bold" }), left: "Bro / Jam / wn *bread*" },
    { what: "a link", offset: 0, make: (shared: Shared) => run(shared, at("list-line0", 0, 5), "toggleMark", { type: "link", attrs: { href: "https://example.com" } }), left: " / Jam / [Brown] bread" },
    { what: "taking bold off", offset: 0, make: (shared: Shared) => run(shared, at("list-line0", 0, 5), "toggleMark", { type: "bold" }), isBold: true, left: " / Jam / Brown bread" },
  ])("still refuses $what that someone's pasted list took along to a line of its own", ({ make, offset, isBold, left }) => {
    const shared = open();
    shared.ben({ type: "insert_block", parentId: null, index: 3, block: items("list", "Brown bread") });
    if (isBold) shared.ben({ type: "add_mark", blockId: "list-line0", from: 0, to: 5, mark: { type: "bold" } });
    type(shared, "eggs", 4, "!");
    make(shared);
    pasteJam(shared, offset);
    const before = `Eggs! / Buy milk / Tea / ${left}`;
    expect(shown(shared)).toBe(before);
    const result = shared.ann.run("undo");
    expect(result.ok ? null : result.error.code).toBe("undo_conflict");
    expect(shown(shared)).toBe(before);
  });

  it.each([
    { what: "a heading in a line that was removed, as its text can be elsewhere", add: line("extra", "Extra"), make: (shared: Shared) => run(shared, at("extra", 0), "setBlockType", { type: "heading", attrs: { level: 1 } }) },
    { what: "a divider that was removed, as another can't be told from it", make: ({ ann }: Shared) => ann.apply({ ops: [{ type: "insert_block", parentId: null, index: 3, block: { id: "extra", type: "horizontal_rule" } }], actor: ann.actor }) },
  ])("still refuses $what", ({ add, make }) => {
    const shared = open();
    type(shared, "eggs", 4, "!");
    if (add) shared.ben({ type: "insert_block", parentId: null, index: 3, block: add });
    make(shared);
    shared.ben({ type: "remove_block", blockId: "extra" });
    const result = shared.ann.run("undo");
    expect(result.ok ? null : result.error.code).toBe("undo_conflict");
    expect(shown(shared)).toBe("Eggs! / Buy milk / Tea");
  });

  it.each([
    { typed: "x", taken: [1], back: "x tea and " },
    { typed: "oat ", taken: [1, 1, 1, 1], back: "oat " },
  ])("undoes or refuses typing of $typed that comes back in the other person's text, and leaves the step before it", ({ typed, taken, back }) => {
    const shared = open();
    type(shared, "eggs", 4, "!");
    type(shared, "milk", 0, typed);
    for (const length of taken) shared.ben(remove("milk", 0, length));
    shared.ben(insert("milk", 0, back));
    // Over sync, a word that comes back whole is known to be hers.
    const isUndone = shared.ann.run("undo").ok;
    expect(shown(shared)).toBe(`Eggs! / ${isUndone ? "" : back}Buy milk / Tea`);
  });

  it("goes past typing when the other person typed other words there since", () => {
    const shared = open();
    type(shared, "eggs", 4, "!");
    type(shared, "milk", 0, "oat ");
    shared.ben(remove("milk", 0, 4));
    shared.ben(insert("milk", 0, "then "));
    expect(shared.ann.run("undo").ok).toBe(true);
    expect(shown(shared)).toBe("Eggs / then Buy milk / Tea");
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

describe("text of a step that arrives again from the other editor", () => {
  const words = (editor: Editor) => [...textBlocks(editor.doc)].map(({ content }) => contentText(content!)).join(" / ");
  const put = (editor: Editor, blockId: string, offset: number) => editor.apply({ ops: [], actor: editor.actor, selectionAfter: at(blockId, offset) });

  it.each([
    { ids: "Ann's first", sides: [0, 1], isOnly: false },
    { ids: "Ben's first", sides: [1, 0], isOnly: false },
    { ids: "Ann's first", sides: [0, 1], isOnly: true },
    { ids: "Ben's first", sides: [1, 0], isOnly: true },
  ] as const)("still refuses typing that was kept when its line was removed at the same moment ($ids, her only step: $isOnly)", ({ sides, isOnly }) => {
    const pair = new Pair([line("shop", "Shopping"), line("eggs", "Eggs"), line("milk", "Buy milk"), line("call", "Call Sam")]);
    const [ann, ben] = sides.map((side) => pair.sides[side].editor) as [Editor, Editor];
    if (!isOnly) {
      put(ann, "shop", 8);
      ann.run("insertText", { text: "!" });
      pair.settle();
    }
    put(ann, "milk", 4);
    ann.run("insertText", { text: "oat " });
    ben.apply({ ops: [{ type: "remove_block", blockId: "milk" }], actor: ben.actor });
    put(ben, "call", 0);
    ben.run("deleteBackward");
    pair.settle();
    const before = `Shopping${isOnly ? "" : "!"} / Eggsoat Call Sam`;
    expect([words(ann), words(ben)]).toEqual([before, before]);
    const result = ann.run("undo");
    expect(result.ok ? null : result.error.code).toBe("undo_conflict");
    pair.settle();
    expect([words(ann), words(ben)]).toEqual([before, before]);
  });

  it("still refuses a link that the other person's words ended up in when they undid at the same moment", () => {
    const pair = new Pair([line("a", "one"), line("b", "Call Sam")]);
    // Only with these client ids do Ben's words land inside the link.
    const [ben, ann] = pair.sides.map(({ editor }) => editor) as [Editor, Editor];
    ann.apply({ ops: [], actor: ann.actor, selectionAfter: at("a", 3) });
    ann.run("insertText", { text: "!" });
    pair.settle();
    ben.apply({ ops: [], actor: ben.actor, selectionAfter: at("b", 0, 4) });
    ben.run("insertText", { text: "xy" });

    pair.settle();
    ann.apply({ ops: [], actor: ann.actor, selectionAfter: at("b", 0, 2) });
    ann.run("toggleMark", { type: "link", attrs: { href: "https://example.com" } });
    ben.run("undo");
    pair.settle();
    expect(words(ann)).toBe("one! / Call Sam");
    const hasLink = () => findBlock(ann.doc, "b")!.content!.some(({ marks }) => marks?.some(({ type: kind }) => kind === "link"));
    expect(hasLink()).toBe(true);
    const result = ann.run("undo");
    expect(result.ok ? null : result.error.code).toBe("undo_conflict");
    expect(words(ann)).toBe("one! / Call Sam");
  });
});

it("still refuses typing whose letters the other person's undo put back one by one, when both undid at the same moment", () => {
  const pair = new Pair([items("list", "Buy", "tea")]);
  // Only with these client ids do both undos end in this text.
  const [ben, ann] = pair.sides.map(({ editor }) => editor) as [Editor, Editor];
  const press = (editor: Editor, selection: Selection, command: string, args?: Record<string, unknown>) => {
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: selection });
    expect(editor.run(command, args).ok).toBe(true);
  };
  press(ann, at("list-line0", 3), "insertText", { text: "!" });
  press(ann, at("list-line1", 0), "insertText", { text: "XY" });
  press(ann, at("list-line1", 1), "insertText", { text: "1234" });
  pair.settle();
  press(ben, { kind: "text", anchor: { blockId: "list-line0", offset: 2 }, head: { blockId: "list-line1", offset: 7 } }, "deleteBackward");
  expect([ben.run("undo").ok, ann.run("undo").ok]).toEqual([true, true]);
  pair.settle();
  const lines = () => [...textBlocks(ann.doc)].map(({ content }) => contentText(content!));
  expect(lines()).toEqual(["Buy!", "X1234Ytea"]);
  const result = ann.run("undo");
  expect(result.ok ? null : result.error.code).toBe("undo_conflict");
  expect(lines()).toEqual(["Buy!", "X1234Ytea"]);
});

const action = fc.record({
  who: fc.constantFrom(0 as const, 1 as const),
  what: fc.constantFrom("type", "type", "link", "link", "bold", "heading", "delete", "delete", "enter", "paste list", "remove line", "undo", "undo", "undo", "undo", "redo"),
  line: fc.nat(20),
  from: fc.nat(20),
  to: fc.nat(20),
  isSent: fc.boolean(),
});

it("passes over no step whose letters or link are still in the document (property)", () => {
  fc.assert(
    fc.property(fc.array(action, { minLength: 10, maxLength: 26 }), fc.boolean(), (actions, isCrossing) => {
      // Every letter and every link is there once, so what is left of a step can be seen in the document alone.
      let made = 0;
      const letters = (count: number) => Array.from({ length: count }, () => String.fromCodePoint(0x4e00 + made++)).join("");
      const pair = new Pair([line("a", letters(4)), items("list", letters(5), letters(4)), line("c", letters(4))]);
      for (const { who, what, line: index, from, to, isSent } of [...actions, ...actions.slice(0, 6).map((last) => ({ ...last, what: "undo" as const }))]) {
        const { editor } = pair.sides[who];
        if (what === "undo" || what === "redo") {
          const steps = [...historyOf(editor.state.history, editor.actor)[what]].reverse().map(({ start: first, end }) => logRange(editor.state.history, first, end).map(({ applied }) => applied.op));
          const before = JSON.stringify(editor.doc);
          const result = editor.run(what);
          const left = historyOf(editor.state.history, editor.actor)[what].length;
          const isLastTried = result.ok || !result.error.code.startsWith("nothing_to_");
          for (const op of steps.slice(0, steps.length - left - (isLastTried ? 1 : 0)).flat()) {
            expect(["insert_inline", "insert_block", "add_mark", "remove_mark"]).toContain(op.type);
            const put = op.type === "insert_inline" ? op.inlines.map((inline) => ("text" in inline ? inline.text : "")).join("") : op.type === "insert_block" ? JSON.stringify(op.block) : "";
            for (const letter of put.match(/[\u4e00-\u9fff]/g) ?? []) expect(before).not.toContain(letter);
            if (op.type === "add_mark" && op.mark.type === "link") expect(before).not.toContain(JSON.stringify(op.mark.attrs!.href));
          }
        } else {
          const lines = [...textBlocks(editor.doc)];
          const { id, content } = lines[index % lines.length]!;
          const { length } = contentText(content!);
          const [first, last] = [from % (length + 1), to % (length + 1)].sort((a, b) => a - b) as [number, number];
          const isRange = what === "link" || what === "bold" || what === "delete";
          editor.apply({ ops: [], actor: editor.actor, selectionAfter: at(id, first, isRange ? last : first) });
          if (what === "remove line") editor.apply({ ops: [{ type: "remove_block", blockId: id }], actor: editor.actor });
          else if (what === "type") editor.run("insertText", { text: letters(1 + (to % 4)) });
          else if (what === "link") editor.run("toggleMark", { type: "link", attrs: { href: `https://example.com/${made++}/` } });
          else if (what === "bold") editor.run("toggleMark", { type: "bold" });
          else if (what === "heading") editor.run("setBlockType", { type: "heading", attrs: { level: 1 } });
          else if (what === "delete") editor.run("deleteBackward");
          else if (what === "enter") editor.run("splitBlock");
          else editor.run("insertContent", { blocks: [items("new", letters(2), letters(2))] });
        }
        if (!isCrossing || isSent) pair.settle();
      }
    }),
    { numRuns: propertyRuns() },
  );
}, 60_000);
