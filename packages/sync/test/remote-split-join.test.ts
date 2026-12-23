// Someone else's Enter reaches an editor as a split (#720) and their join as a join (#730), so what points into the text follows it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { createEditor, findBlock, findBlockSuggestions, textBlocks, type Actor, type Block, type Doc, type Editor, type Operation, type Point, type Selection, type Transaction } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { bindEditor, bindYDoc, createPresence, readDoc, type YDocBinding } from "../src/index.ts";

interface Person {
  readonly editor: Editor;
  readonly ydoc: Y.Doc;
  readonly binding: YDocBinding;
  readonly heard: Transaction[];
}

/** People on one document. `deliver` brings everyone up to date: each gets what they miss as one update. */
function together(blocks: readonly Block[], ...names: string[]): { people: Person[]; deliver(): void } {
  const first = new Y.Doc();
  first.clientID = 100;
  bindYDoc(first, { onRemoteTransaction: () => {} }).applyOperations(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  const people = names.map((id, i) => {
    const ydoc = new Y.Doc();
    ydoc.clientID = i + 1;
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(first));
    const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id } });
    const heard: Transaction[] = [];
    // Without onRemoteRefused, a transaction the engine refuses throws.
    const binding = bindEditor(ydoc, editor);
    editor.subscribe((change) => change.actor.id !== id && heard.push(change.transaction));
    return { editor, ydoc, binding, heard };
  });
  return {
    people,
    deliver() {
      for (const from of people) for (const to of people) if (from !== to) Y.applyUpdate(to.ydoc, Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc)));
    },
  };
}

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: text === "" ? [] : [{ text }] });
const at = (blockId: string, offset: number): Point => ({ blockId, offset });
const range = (anchor: Point, head: Point): Selection => ({ kind: "text", anchor, head });
const caret = (blockId: string, offset: number): Selection => range(at(blockId, offset), at(blockId, offset));

function select(person: Person, selection: Selection): void {
  expect(person.editor.apply({ ops: [], actor: person.editor.actor, selectionAfter: selection, addToHistory: false }).ok).toBe(true);
}

function type(person: Person, text: string): void {
  expect(person.editor.command("insertText", { text }).ok).toBe(true);
}

/** Text of every text block, in document order. */
function lines(doc: Doc): string[] {
  const textOf = (block: Block): string[] => (block.content ? [block.content.map((inline) => ("text" in inline ? inline.text : "*")).join("")] : (block.children ?? []).flatMap(textOf));
  return doc.blocks.flatMap(textOf);
}

/** The text on each side of a point in its block. */
function around(doc: Doc, point: Point): string {
  const text = lines({ blocks: [findBlock(doc, point.blockId)!] })[0]!;
  return `${text.slice(0, point.offset)}|${text.slice(point.offset)}`;
}

function shown(person: Person): string[] {
  const { doc, selection } = person.editor;
  return selection.kind === "text" ? [around(doc, selection.anchor), around(doc, selection.head)] : ["blocks"];
}

describe("someone else's Enter", () => {
  it.each([
    { where: "before the caret", caretAt: 8, expected: "wo|rld" },
    { where: "right at the caret", caretAt: 6, expected: "|world" },
    { where: "after the caret", caretAt: 3, expected: "hel|lo " },
  ])("$where", ({ caretAt, expected }) => {
    const { people, deliver } = together([paragraph("p", "hello world")], "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    select(ana, caret("p", caretAt));
    select(ben, caret("p", 6));
    ben.editor.command("splitBlock");
    deliver();
    expect(lines(ana.editor.doc)).toEqual(["hello ", "world"]);
    expect(shown(ana)).toEqual([expected, expected]);
  });

  it("at the end of the line leaves the caret there", () => {
    const { people, deliver } = together([paragraph("p", "hello")], "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    select(ana, caret("p", 5));
    select(ben, caret("p", 5));
    ben.editor.command("splitBlock");
    deliver();
    expect(ana.editor.selection).toEqual(caret("p", 5));
  });

  it("inside a selection leaves the same text selected, in either direction", () => {
    for (const isBackward of [false, true]) {
      const { people, deliver } = together([paragraph("p", "hello world")], "ana", "ben");
      const [ana, ben] = people as [Person, Person];
      select(ana, isBackward ? range(at("p", 8), at("p", 2)) : range(at("p", 2), at("p", 8)));
      select(ben, caret("p", 6));
      ben.editor.command("splitBlock");
      deliver();
      expect(shown(ana)).toEqual(isBackward ? ["wo|rld", "he|llo "] : ["he|llo ", "wo|rld"]);
    }
  });

  it("in a list item takes the caret into the new item", () => {
    const item: Block = { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [paragraph("p", "hello world")] }, { id: "j", type: "list_item", children: [paragraph("q", "next")] }] };
    const { people, deliver } = together([item], "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    select(ana, caret("p", 8));
    select(ben, caret("p", 6));
    ben.editor.command("splitBlock");
    deliver();
    expect(findBlock(ana.editor.doc, "l")!.children).toHaveLength(3);
    expect(ana.editor.doc).toEqual(ben.editor.doc);
    expect(shown(ana)[1]).toBe("wo|rld");
  });

  it("twice, with typing and formatting around it, in one update", () => {
    const { people, deliver } = together([paragraph("p", "one two three")], "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    select(ana, range(at("p", 5), at("p", 10)));
    select(ben, range(at("p", 9), at("p", 13)));
    ben.editor.command("toggleMark", { type: "bold" });
    select(ben, caret("p", 4));
    ben.editor.command("splitBlock");
    type(ben, "> ");
    select(ben, caret((ben.editor.selection as { head: Point }).head.blockId, 6));
    ben.editor.command("splitBlock");
    deliver();
    expect(lines(ana.editor.doc)).toEqual(["one ", "> two ", "three"]);
    expect(ana.editor.doc).toEqual(ben.editor.doc);
    expect(shown(ana)).toEqual(["> t|wo ", "th|ree"]);
  });

  it("before text just typed: undo takes that text back out of the new block", () => {
    const { people, deliver } = together([paragraph("p", "hello world")], "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    select(ana, caret("p", 11));
    type(ana, "!!");
    deliver();
    select(ben, caret("p", 6));
    ben.editor.command("splitBlock");
    deliver();
    expect(lines(ana.editor.doc)).toEqual(["hello ", "world!!"]);
    expect(ana.editor.command("undo").ok).toBe(true);
    deliver();
    expect(lines(ana.editor.doc)).toEqual(["hello ", "world"]);
    expect(ben.editor.doc).toEqual(ana.editor.doc);
    expect(ana.editor.command("redo").ok).toBe(true);
    expect(lines(ana.editor.doc)).toEqual(["hello ", "world!!"]);
    // And the Enter itself can be undone by who pressed it, with the caret going back too.
    deliver();
    expect(ben.editor.command("undo").ok).toBe(true);
    deliver();
    expect(lines(ana.editor.doc)).toEqual(["hello world!!"]);
  });

  it("keeps the new block's type, attrs and suggestion", () => {
    const heading: Block = { id: "h", type: "heading", attrs: { level: 2 }, content: [{ text: "Title text" }] };
    const { people, deliver } = together([heading], "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    ben.editor.command("setSuggesting", { on: true });
    select(ana, caret("h", 8));
    select(ben, caret("h", 6));
    ben.editor.command("splitBlock");
    deliver();
    expect(ana.editor.doc).toEqual(ben.editor.doc);
    expect(readDoc(ana.ydoc)).toEqual(ana.editor.doc);
    expect(shown(ana)[0]).toBe("te|xt");
  });

  it("moves the caret shown for someone else", () => {
    const actors: Actor[] = ["ana", "ben", "cy"].map((id) => ({ kind: "user", id }));
    const { people, deliver } = together([paragraph("p", "hello world")], "ana", "ben", "cy");
    const [ana, ben, cy] = people as [Person, Person, Person];
    const rooms = [ana, cy].map(({ ydoc, binding }, i) => {
      const awareness = new Awareness(ydoc);
      return { awareness, presence: createPresence(awareness, { actor: actors[i * 2]!, binding }) };
    });
    const share = (): void => applyAwarenessUpdate(rooms[1]!.awareness, encodeAwarenessUpdate(rooms[0]!.awareness, [ana.ydoc.clientID]), "net");
    select(ana, caret("p", 8));
    rooms[0]!.presence.setSelection(ana.editor.selection);
    share();
    select(ben, caret("p", 6));
    ben.editor.command("splitBlock");
    deliver();
    const seen = (): string => around(cy.editor.doc, (rooms[1]!.presence.peers()[0]!.selection as { head: Point }).head);
    // Where the caret was shared before the Enter, and as ana's editor shares it afterwards.
    expect(seen()).toBe("wo|rld");
    rooms[0]!.presence.setSelection(ana.editor.selection);
    share();
    expect(seen()).toBe("wo|rld");
    for (const { awareness } of rooms) awareness.destroy();
  });
});

describe("someone else's join", () => {
  const twoLines = [paragraph("p", "one"), paragraph("q", "two")];

  it.each([
    { where: "in the second line", line: "q", caretAt: 2, expected: "onetw|o" },
    { where: "at the start of the second line", line: "q", caretAt: 0, expected: "one|two" },
    { where: "at the end of the first line", line: "p", caretAt: 3, expected: "one|two" },
    { where: "in the first line", line: "p", caretAt: 1, expected: "o|netwo" },
  ])("$where keeps the caret between the same letters", ({ line, caretAt, expected }) => {
    const { people, deliver } = together(twoLines, "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    select(ana, caret(line, caretAt));
    select(ben, caret("q", 0));
    ben.editor.command("deleteBackward");
    deliver();
    expect(lines(ana.editor.doc)).toEqual(["onetwo"]);
    expect(shown(ana)).toEqual([expected, expected]);
  });

  it("keeps a selection across the two lines, in either direction", () => {
    for (const isBackward of [false, true]) {
      const { people, deliver } = together(twoLines, "ana", "ben");
      const [ana, ben] = people as [Person, Person];
      select(ana, isBackward ? range(at("q", 1), at("p", 1)) : range(at("p", 1), at("q", 1)));
      select(ben, caret("q", 0));
      ben.editor.command("deleteBackward");
      deliver();
      expect(shown(ana)).toEqual(isBackward ? ["onet|wo", "o|netwo"] : ["o|netwo", "onet|wo"]);
    }
  });

  it("of two list items keeps the caret, and the item goes", () => {
    const list: Block = { id: "l", type: "bullet_list", children: twoLines.map((block, i) => ({ id: `i${i}`, type: "list_item", children: [block] })) };
    const { people, deliver } = together([list], "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    select(ana, caret("q", 2));
    select(ben, caret("p", 3));
    ben.editor.command("deleteForward");
    deliver();
    expect(ana.editor.doc).toEqual(ben.editor.doc);
    expect(findBlock(ana.editor.doc, "l")!.children).toHaveLength(1);
    expect(shown(ana)[0]).toBe("onetw|o");
  });

  it("by deleting across several lines keeps a caret after the deletion, and puts one inside it where the ends meet", () => {
    for (const [caretIn, expected] of [[caret("r", 4), "ofou|r"], [caret("q", 1), "o|four"]] as const) {
      const { people, deliver } = together([...twoLines, paragraph("r", "xfour")], "ana", "ben");
      const [ana, ben] = people as [Person, Person];
      select(ana, caretIn);
      select(ben, range(at("p", 1), at("r", 1)));
      ben.editor.command("deleteBackward");
      deliver();
      expect(lines(ana.editor.doc)).toEqual(["ofour"]);
      expect(shown(ana)[0]).toBe(expected);
    }
  });

  it("by deleting across two lines takes the text out of each line on its own, so an undo that puts it back is known", () => {
    const { people, deliver } = together([paragraph("a", "one"), paragraph("b", "two")], "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    select(ben, range(at("a", 1), at("b", 2)));
    expect(ben.editor.command("deleteSelection").ok).toBe(true);
    deliver();
    expect(lines(ana.editor.doc)).toEqual(["oo"]);
    expect(ana.heard.flatMap(({ ops }) => ops)).toMatchObject([
      { type: "merge_block", blockId: "b", intoBlockId: "a" },
      { type: "remove_inline", blockId: "a", offset: 1, length: 2, removed: [{ text: "ne" }] },
      { type: "remove_inline", blockId: "a", offset: 1, length: 2, removed: [{ text: "tw" }] },
    ]);
  });

  it("by deleting across two lines, written as one edit of the joined text, is told as a removal from each line, and undo knows what comes back", () => {
    const { people, deliver } = together([paragraph("a", "one two")], "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    select(ana, caret("a", 3));
    expect(ana.editor.command("splitBlock").ok).toBe(true);
    deliver();
    const { id } = ana.editor.doc.blocks[1]!;
    // The two removals follow each other on one block, so they are stored together (#776).
    const ops: Operation[] = [
      { type: "merge_block", blockId: id, intoBlockId: "a" },
      { type: "remove_inline", blockId: "a", offset: 1, length: 2 },
      { type: "remove_inline", blockId: "a", offset: 1, length: 3 },
    ];
    expect(ben.editor.apply({ ops, actor: ben.editor.actor }).ok).toBe(true);
    ana.heard.length = 0;
    deliver();
    expect(lines(ana.editor.doc)).toEqual(["oo"]);
    expect(ana.heard.flatMap((heard) => heard.ops)).toMatchObject(ops);
    expect(ben.editor.command("undo").ok).toBe(true);
    deliver();
    expect(lines(ana.editor.doc)).toEqual(["one", " two"]);
    expect(ana.editor.command("undo").ok).toBe(true);
    deliver();
    for (const { editor } of people) expect(lines(editor.doc)).toEqual(["one two"]);
  });

  it("and Enter elsewhere in the joined text, in one update", () => {
    const { people, deliver } = together([...twoLines, paragraph("r", "three")], "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    select(ana, range(at("q", 1), at("r", 3)));
    select(ben, caret("q", 0));
    ben.editor.command("deleteBackward");
    select(ben, caret("r", 0));
    ben.editor.command("deleteBackward");
    select(ben, caret("p", 5));
    ben.editor.command("splitBlock");
    type(ben, "-");
    deliver();
    expect(lines(ana.editor.doc)).toEqual(["onetw", "-othree"]);
    expect(ana.editor.doc).toEqual(ben.editor.doc);
    expect(shown(ana)).toEqual(["onet|w", "-othr|ee"]);
  });

  it("after text was typed in the second line: undo takes that text out of the joined one, and redo puts it back", () => {
    const { people, deliver } = together(twoLines, "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    select(ana, caret("q", 1));
    type(ana, "!!");
    deliver();
    select(ben, caret("q", 0));
    ben.editor.command("deleteBackward");
    deliver();
    expect(lines(ana.editor.doc)).toEqual(["onet!!wo"]);
    expect(ana.editor.command("undo").ok).toBe(true);
    deliver();
    expect(lines(ben.editor.doc)).toEqual(["onetwo"]);
    expect(ana.editor.command("redo").ok).toBe(true);
    deliver();
    expect(lines(ben.editor.doc)).toEqual(["onet!!wo"]);
    expect(ana.editor.doc).toEqual(ben.editor.doc);
    // The join itself is ben's to undo.
    expect(ben.editor.command("undo").ok).toBe(true);
    deliver();
    expect(lines(ana.editor.doc)).toEqual(["one", "t!!wo"]);
  });

  it("while text is typed in the second line keeps that text and the caret after it", () => {
    const { people, deliver } = together(twoLines, "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    select(ana, caret("q", 1));
    type(ana, "XY");
    select(ben, caret("q", 0));
    ben.editor.command("deleteBackward");
    deliver();
    expect(shown(ana)[0]).toBe("onetXY|wo");
    expect(ben.editor.doc).toEqual(ana.editor.doc);
  });
});

describe("someone else's join around a block suggested to move (#543)", () => {
  /** Each block by its id (`+` for one made since), with its pending suggestion and its text or blocks. */
  const outline = (blocks: readonly Block[]): string =>
    blocks
      .map(({ id, suggestion, children, content }) => {
        const name = `${id.length === 1 ? id : "+"}${suggestion ? `<${suggestion.kind}>` : ""}`;
        return children ? `${name}(${outline(children)})` : `${name}:${(content ?? []).map((inline) => ("text" in inline ? inline.text : "*")).join("")}`;
      })
      .join(" ");
  const containers = [
    { name: "quote", command: "toggleContainer", args: { type: "blockquote" }, within: (text: string) => `+(${text})`, pending: (text: string) => `+<insert>(${text})` },
    { name: "list", command: "toggleList", args: { type: "bullet_list" }, within: (text: string) => `+(+(${text}))`, pending: (text: string) => `+<insert>(+(${text}))` },
  ] as const;
  // Ben joins the line to the one before it, as he sees them before he hears of the move of "b".
  const joins = [
    { joined: "the moved block to the line above", line: "b", shown: () => "a:aabb +<remove>: c:cc d:dd", accepted: () => "a:aabb c:cc d:dd", rejected: "a:aabb c:cc d:dd" },
    { joined: "the line below to the moved block", line: "c", shown: (pending: (text: string) => string) => `a:aa ${pending("b<move>:bbcc")} +<remove>: d:dd`, accepted: (within: (text: string) => string) => `a:aa ${within("b:bbcc")} d:dd`, rejected: "a:aa b:bbcc d:dd" },
    { joined: "two lines below it", line: "d", shown: (pending: (text: string) => string) => `a:aa ${pending("b<move>:bb")} +<remove>: c:ccdd`, accepted: (within: (text: string) => string) => `a:aa ${within("b:bb")} c:ccdd`, rejected: "a:aa b:bb c:ccdd" },
  ];

  for (const { name, command, args, within, pending } of containers) {
    for (const { joined, line, shown: shownAs, accepted, rejected } of joins) {
      it(`${joined}, moved into a ${name}: both parts of the move stay, accept, reject and undo work, for someone who hears of both at once too`, () => {
        for (const ending of ["accept", "reject", "undo"] as const) {
          const { people, deliver } = together([paragraph("a", "aa"), paragraph("b", "bb"), paragraph("c", "cc"), paragraph("d", "dd")], "ana", "ben", "cy");
          const [ana, ben, cy] = people as [Person, Person, Person];
          expect(ana.editor.command("setSuggesting", { on: true }).ok).toBe(true);
          select(ana, caret("b", 0));
          expect((ana.editor.command as (name: string, args: unknown) => { ok: boolean })(command, args).ok).toBe(true);
          select(ben, caret(line, 0));
          expect(ben.editor.command("joinBackward").ok).toBe(true);
          // Cy gets both changes as one update.
          Y.applyUpdate(ben.ydoc, Y.encodeStateAsUpdate(ana.ydoc));
          Y.applyUpdate(cy.ydoc, Y.encodeStateAsUpdate(ben.ydoc));
          deliver();
          const isEqual = (expected: string) => {
            for (const { editor, ydoc } of people) {
              expect(outline(editor.doc.blocks)).toBe(expected);
              expect(editor.doc).toEqual(readDoc(ydoc));
            }
          };
          for (const { heard } of [ana, cy]) expect(heard.flatMap(({ ops }) => ops)).toContainEqual(expect.objectContaining({ type: "merge_block", blockId: line }));
          isEqual(shownAs(pending));

          expect(ana.editor.command("setSuggesting", { on: false }).ok).toBe(true);
          if (ending === "undo") expect(ana.editor.command("undo").ok).toBe(true);
          else {
            const suggestions = [...new Set(findBlockSuggestions(cy.editor.doc).map(({ suggestion }) => suggestion))];
            expect(cy.editor.command(ending === "accept" ? "acceptSuggestions" : "rejectSuggestions", { suggestions }).ok).toBe(true);
          }
          deliver();
          isEqual(ending === "accept" ? accepted(within) : rejected);
          expect(ben.editor.command("undo").ok).toBe(true);
          deliver();
          isEqual(ending === "accept" && line !== "b" ? `a:aa ${within("b:bb")} c:cc d:dd` : "a:aa b:bb c:cc d:dd");
        }
      });
    }
  }
});

describe("undo around a join someone else made and took back (#741)", () => {
  const start = [paragraph("a", "abcd"), paragraph("b", "efgh"), paragraph("c", "ijkl")];
  /** Runs a command where the person's text says, and brings everyone up to date. */
  function act(deliver: () => void, person: Person, command: "splitBlock" | "deleteBackward" | "undo" | "redo", from?: readonly [line: number, offset: number], to = from): boolean {
    const blocks = [...textBlocks(person.editor.doc)];
    if (from && to) select(person, range(at(blocks[from[0]]!.id, from[1]), at(blocks[to[0]]!.id, to[1])));
    const { ok } = person.editor.command(command);
    deliver();
    return ok;
  }

  it("undoing an Enter whose first half was joined up and parted again joins the two halves", () => {
    const { people, deliver } = together(start.slice(0, 2), "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    act(deliver, ana, "splitBlock", [1, 1]);
    act(deliver, ben, "deleteBackward", [1, 0]);
    act(deliver, ben, "undo");
    expect(lines(ana.editor.doc)).toEqual(["abcd", "e", "fgh"]);
    expect(act(deliver, ana, "undo")).toBe(true);
    for (const { editor } of people) expect(lines(editor.doc)).toEqual(["abcd", "efgh"]);
  });

  it("redoing a join into a line that was joined up and parted again joins the same two lines", () => {
    const { people, deliver } = together(start, "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    act(deliver, ana, "deleteBackward", [2, 0]);
    act(deliver, ana, "undo");
    act(deliver, ben, "deleteBackward", [1, 0]);
    act(deliver, ben, "undo");
    expect(act(deliver, ana, "redo")).toBe(true);
    for (const { editor } of people) expect(lines(editor.doc)).toEqual(["abcd", "efghijkl"]);
  });

  it("undoing a join after a deletion across it came back keeps the text in order", () => {
    const { people, deliver } = together(start, "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    act(deliver, ana, "deleteBackward", [2, 0]);
    act(deliver, ben, "deleteBackward", [0, 0], [1, 5]);
    act(deliver, ben, "undo");
    act(deliver, ana, "undo");
    for (const { editor } of people) expect(lines(editor.doc).join("")).toBe("abcdefghijkl");
  });

  it("undoing a join puts the line back right below the one it was joined to, when that was joined up twice since (#1154)", () => {
    const { people, deliver } = together(start, "ana", "ben");
    const [ana, ben] = people as [Person, Person];
    act(deliver, ana, "deleteBackward", [1, 0]);
    act(deliver, ana, "undo");
    act(deliver, ben, "deleteBackward", [2, 0]);
    act(deliver, ana, "deleteBackward", [1, 0]);
    act(deliver, ana, "splitBlock", [0, 0]);
    act(deliver, ana, "splitBlock", [1, 9]);
    for (const { editor } of people) expect(lines(editor.doc)).toEqual(["", "abcdefghi", "jkl"]);
    expect(act(deliver, ben, "undo")).toBe(true);
    for (const { editor } of people) expect(lines(editor.doc)).toEqual(["", "abcdefgh", "i", "jkl"]);
  });

  it("Enters, joins, undo and redo by two people never change the order of the text (property)", () => {
    const step = fc.record({ who: fc.nat(1), command: fc.constantFrom("splitBlock", "splitBlock", "deleteBackward", "deleteBackward", "undo", "undo", "redo"), line: fc.nat(20), offset: fc.nat(20) } as const);
    fc.assert(
      fc.property(fc.array(step, { minLength: 3, maxLength: 12 }), (steps) => {
        const { people, deliver } = together(start, "ana", "ben");
        for (const { who, command, line, offset } of steps) {
          const person = people[who]!;
          const blocks = lines(person.editor.doc);
          const on = line % blocks.length;
          // Backspace at the start of a line only: nothing but its place changes.
          act(deliver, person, command, [on, command === "splitBlock" ? offset % (blocks[on]!.length + 1) : 0]);
          for (const { editor } of people) expect(lines(editor.doc).join("")).toBe("abcdefghijkl");
        }
      }),
      {
        numRuns: propertyRuns(),
        // Ana joins a line, undoes that and joins it again; Ben joined the next line to it in between, and undoes that at the end (#1154).
        examples: [[[
          { who: 0, command: "deleteBackward", line: 10, offset: 0 },
          { who: 0, command: "undo", line: 0, offset: 0 },
          { who: 1, command: "deleteBackward", line: 20, offset: 0 },
          { who: 0, command: "deleteBackward", line: 3, offset: 0 },
          { who: 0, command: "splitBlock", line: 0, offset: 0 },
          { who: 0, command: "splitBlock", line: 3, offset: 9 },
          { who: 1, command: "undo", line: 0, offset: 0 },
        ]]],
      },
    );
  });
});

describe("any edits", () => {
  const step = fc.record({ who: fc.nat(1), what: fc.constantFrom("split", "split", "join", "join", "type", "delete", "bold", "undo", "deliver", "indent", "list"), from: fc.nat(60), to: fc.nat(60) });

  /** A selection between two places counted over the document's text. */
  const between = (doc: Doc, from: number, to: number): Selection | null => {
    const points: Point[] = [];
    const visit = (block: Block): void => {
      if (block.content) for (let i = 0; i <= lines({ blocks: [block] })[0]!.length; i++) points.push(at(block.id, i));
      block.children?.forEach(visit);
    };
    doc.blocks.forEach(visit);
    return points.length === 0 ? null : range(points[from % points.length]!, points[to % points.length]!);
  };

  it("the engine takes every remote change, and the editors end up equal to the Y.Docs", () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 25 }), (steps) => {
        const { people, deliver } = together(
          [paragraph("p", "hello world"), { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [paragraph("q", "first item")] }] }, { id: "b", type: "blockquote", children: [paragraph("r", "quoted text")] }],
          "ana",
          "ben",
        );
        for (const { who, what, from, to } of steps) {
          const { editor } = people[who]!;
          if (what === "deliver") {
            deliver();
            continue;
          }
          const selection = between(editor.doc, from, what === "delete" || what === "bold" ? to : from);
          if (selection) select(people[who]!, selection);
          // A command that doesn't apply here is refused, which is fine.
          if (what === "join" && editor.selection.kind === "text") select(people[who]!, caret(editor.selection.head.blockId, 0));
          if (what === "split") editor.command("splitBlock");
          else if (what === "type") editor.command("insertText", { text: "xy" });
          else if (what === "delete" || what === "join") editor.command("deleteBackward");
          else if (what === "bold") editor.command("toggleMark", { type: "bold" });
          else if (what === "undo") editor.command("undo");
          else if (what === "indent") editor.command("indent");
          else editor.run("toggleList", { type: "bullet_list" });
        }
        deliver();
        deliver();
        const [ana, ben] = people as [Person, Person];
        expect(ana.editor.doc).toEqual(readDoc(ana.ydoc));
        expect(ben.editor.doc).toEqual(readDoc(ben.ydoc));
        expect(ana.editor.doc).toEqual(ben.editor.doc);
      }),
      { numRuns: propertyRuns() },
    );
  });
});

describe("many Enters or joins in one block at once", () => {
  /** Someone who opened the document as `state` has it. */
  const openedWith = (state: Uint8Array): Person => {
    const ydoc = new Y.Doc();
    ydoc.clientID = 3;
    Y.applyUpdate(ydoc, state);
    const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id: "ana" } });
    return { editor, ydoc, binding: bindEditor(ydoc, editor), heard: [] };
  };

  /** The fastest of three times one person takes to receive what `edit` does to `author`'s document, each from a fresh start. */
  const timeReceiving = (author: Person, edit: Operation[], blocks: number): number => {
    const before = Y.encodeStateAsUpdate(author.ydoc);
    const seen = Y.encodeStateVector(author.ydoc);
    expect(author.editor.apply({ ops: edit, actor: author.editor.actor }).ok).toBe(true);
    const update = Y.encodeStateAsUpdate(author.ydoc, seen);
    const receivers = [openedWith(before), openedWith(before), openedWith(before)];
    let run = 0;
    const { ms } = timeFastest(() => Y.applyUpdate(receivers[run++]!.ydoc, update), receivers.length);
    for (const { editor } of receivers) {
      expect(lines(editor.doc)).toHaveLength(blocks);
      expect(editor.doc).toEqual(author.editor.doc);
    }
    return ms;
  };

  it("are written within the time budget", () => {
    const receiveSplits = (count: number): number => {
      const content = Array.from({ length: count * 2 }, (_, i) => ({ text: "ab", ...(i % 2 === 0 ? { marks: [{ type: "bold" }] } : {}) }));
      const [ben] = together([{ id: "p", type: "paragraph", content }], "ben").people as [Person];
      return timeReceiving(ben, Array.from({ length: count - 1 }, (_, i) => ({ type: "split_block", blockId: "p", offset: (count - 1 - i) * 4, newBlockId: `n${count - 1 - i}` })), count);
    };
    receiveSplits(50); // warm-up
    expect(receiveSplits(2000)).toBeLessThan(timeBudgetMs());
  });

  it("joining them all again is written within the time budget", () => {
    const receiveJoins = (count: number): number => {
      const content = (i: number) => [{ text: `a${i}` }, { text: "b", marks: [{ type: "bold" }] }];
      const [ben] = together([{ id: "p", type: "paragraph", content: content(0) }], "ben").people as [Person];
      const whole = Array.from({ length: count }, (_, i) => content(i)).flat();
      expect(ben.editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 3, inlines: whole }], actor: ben.editor.actor }).ok).toBe(true);
      const splits = Array.from({ length: count - 1 }, (_, i) => ({ type: "split_block" as const, blockId: "p", offset: (count - 1 - i) * 3, newBlockId: `n${count - 1 - i}` }));
      expect(ben.editor.apply({ ops: splits, actor: ben.editor.actor }).ok).toBe(true);
      return timeReceiving(ben, splits.map(({ newBlockId }) => newBlockId).reverse().map((blockId) => ({ type: "merge_block", blockId, intoBlockId: "p" })), 1);
    };
    receiveJoins(50); // warm-up
    expect(receiveJoins(2000)).toBeLessThan(timeBudgetMs());
  }, 60_000);
});
