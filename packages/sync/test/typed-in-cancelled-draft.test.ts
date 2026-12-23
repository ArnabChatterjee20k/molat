// Someone types in a paragraph of an agent's answer while offline, and someone else cancels the answer meanwhile (#1270).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { contentText, createEditor, findBlock, findSuggestions, textBlocks, validateDoc, type Actor, type Block, type Editor } from "@molat/engine";
import { startStreamSession, type StreamSession } from "@molat/format";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";

const agent: Actor = { kind: "agent", id: "writer" };
const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const modes = { "the agent's own": { actor: agent }, suggested: { asSuggestion: { author: agent } }, "the person's own": {} } as const;
type Mode = keyof typeof modes;
const modeNames = Object.keys(modes) as Mode[];
const peer = Symbol("peer");

/** People with a copy each. Nobody hears of anything until `sync`. */
class Copies {
  readonly ydocs: readonly Y.Doc[];
  readonly editors: readonly Editor[];

  constructor(count: number, clientIds: (i: number) => number = (i) => i + 1, blocks: readonly Block[] = [p("title", "Title"), p("notes", "Notes")]) {
    this.ydocs = Array.from({ length: count }, (_, i) => Object.assign(new Y.Doc(), { clientID: clientIds(i) }));
    const seeding = bindYDoc(this.ydocs[0]!, { onRemoteTransaction: () => {} });
    seeding.applyOperations(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
    seeding.destroy();
    this.sync();
    this.editors = this.ydocs.map((ydoc, i) => {
      const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id: `u${i}` } });
      bindEditor(ydoc, editor, { canWrite: true });
      return editor;
    });
  }

  /** Brings the copies `who` up to date with each other. */
  sync(who: readonly number[] = this.ydocs.map((_, i) => i)): void {
    // Again until nothing is new: hearing of a change can lead to one, such as text given back.
    for (let round = 0; round < 4; round++) {
      for (const to of who) for (const from of who) if (to !== from) Y.applyUpdate(this.ydocs[to]!, Y.encodeStateAsUpdate(this.ydocs[from]!, Y.encodeStateVector(this.ydocs[to]!)), peer);
    }
  }

  /** The lines, once everyone is up to date: the same valid document for all, and for someone who opens it now. */
  lines(): string[] {
    this.sync();
    const late = new Y.Doc();
    Y.applyUpdate(late, Y.encodeStateAsUpdate(this.ydocs[0]!));
    const doc = readDoc(late);
    for (const editor of this.editors) expect(editor.doc).toEqual(doc);
    expect(validateDoc(doc, this.editors[0]!.schema).ok).toBe(true);
    return linesOf(this.editors[0]!);
  }
}

const linesOf = (editor: Editor): string[] => [...textBlocks(editor.doc)].map((block) => contentText(block.content!));
const drafting = (editor: Editor, mode: Mode): StreamSession => {
  const session = startStreamSession({ controller: editor, schema: editor.schema.spec, at: { after: "title" }, ...modes[mode] });
  if (!session.ok) throw new Error(session.error.message);
  return session.value;
};
function type(editor: Editor, text: string, blockId: string, offset: number): void {
  const point = { blockId, offset };
  expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point, head: point } }).ok).toBe(true);
  expect(editor.run("insertText", { text }).ok).toBe(true);
}
const lineWith = (editor: Editor, text: string): Block => [...textBlocks(editor.doc)].find((block) => contentText(block.content!).includes(text))!;

/** Ana has an answer written, and everyone has it. */
function drafted(mode: Mode, markdown: string, people = 2) {
  const copies = new Copies(people);
  const [ana, ben] = copies.editors as [Editor, Editor];
  const session = drafting(ana, mode);
  expect(session.push(markdown).ok).toBe(true);
  copies.sync();
  return { copies, ana, ben, session };
}

describe.each(modeNames)("cancelling an answer that is %s, while someone types in it offline", (mode) => {
  it("keeps their words on a line of their own where the paragraph was", () => {
    const { copies, ana, ben, session } = drafted(mode, "One\n\nTwo two\n\nThree\n\n");
    type(ben, "mine", lineWith(ben, "Two").id, 3);
    expect(session.cancel().ok).toBe(true);
    expect(linesOf(ana)).toEqual(["Title", "Notes"]);
    expect(copies.lines()).toEqual(["Title", "mine", "Notes"]);
    // It is a line like any other: nothing is pending on it, and both can go on in it.
    expect(findSuggestions(ana.doc)).toEqual([]);
    type(ana, "!", lineWith(ana, "mine").id, 4);
    type(ben, "? ", lineWith(ben, "mine").id, 0);
    expect(copies.lines()).toEqual(["Title", "? mine!", "Notes"]);
  });

  it("keeps them from a list and a table too, without the list and the table", () => {
    for (const markdown of ["- One\n- Two\n- Three\n\nAfter\n\n", "| A | Two |\n| --- | --- |\n| c | d |\n\nAfter\n\n", "> Two\n\nAfter\n\n"]) {
      const { copies, ana, ben, session } = drafted(mode, markdown);
      type(ben, "mine", lineWith(ben, "Two").id, 3);
      expect(session.cancel().ok).toBe(true);
      expect(copies.lines(), markdown).toEqual(["Title", "mine", "Notes"]);
      expect(ana.doc.blocks.map((block) => block.type), markdown).toEqual(["paragraph", "paragraph", "paragraph"]);
    }
  });

  it("keeps what three people type, each line where it was", () => {
    const { copies, ben, session } = drafted(mode, "One\n\nTwo\n\n", 3);
    const cy = copies.editors[2]!;
    type(ben, "ben", lineWith(ben, "One").id, 3);
    type(cy, "cy", lineWith(cy, "Two").id, 0);
    expect(session.cancel().ok).toBe(true);
    copies.sync([0, 2]);
    expect(copies.lines()).toEqual(["Title", "ben", "cy", "Notes"]);
  });

  it("leaves nothing when nobody types in it", () => {
    const { copies, session } = drafted(mode, "One\n\n- Two\n- Three\n\n");
    expect(session.cancel().ok).toBe(true);
    expect(copies.lines()).toEqual(["Title", "Notes"]);
  });
});

it("keeps words typed in a quote when the person then joined their own paragraph to it", () => {
  const { copies, ben, session } = drafted("the agent's own", "> Two\n\n");
  type(ben, "mine ", lineWith(ben, "Two").id, 0);
  const start = { blockId: "notes", offset: 0 };
  ben.apply({ ops: [], actor: ben.actor, selectionAfter: { kind: "text", anchor: start, head: start } });
  expect(ben.run("deleteBackward").ok).toBe(true);
  expect(linesOf(ben)).toEqual(["Title", "mine TwoNotes"]);
  expect(session.cancel().ok).toBe(true);
  expect(copies.lines()).toEqual(["Title", "mine Notes"]);
});

const table = "| A | B |\n| --- | --- |\n| c | d |\n\n";

it("leaves an empty line when the person takes back all they typed in a table's cell", () => {
  const { copies, ben, session } = drafted("the agent's own", table);
  type(ben, "one", lineWith(ben, "B").id, 1);
  type(ben, "two", lineWith(ben, "B").id, 4);
  expect(session.cancel().ok).toBe(true);
  expect(copies.lines()).toEqual(["Title", "onetwo", "Notes"]);
  expect(ben.run("undo").ok).toBe(true);
  expect(copies.lines()).toEqual(["Title", "", "Notes"]);
});

it("shows the same to everyone when an answer that was undone and redone is cancelled", () => {
  const { copies, ana, ben, session } = drafted("the person's own", table);
  expect(ana.run("undo").ok).toBe(true);
  type(ben, "mine", lineWith(ben, "A").id, 1);
  copies.sync();
  expect(ana.run("redo").ok).toBe(true);
  expect(session.cancel().ok).toBe(true);
  expect(copies.lines()).toEqual(["Title", "mine", "Notes"]);
});

it("keeps words on both sides of an Enter, in a quote that someone's own paragraph was joined to", () => {
  const { copies, ben, session } = drafted("the agent's own", "> Two\n\n");
  const caret = (blockId: string, offset: number): void => void ben.apply({ ops: [], actor: ben.actor, selectionAfter: { kind: "text", anchor: { blockId, offset }, head: { blockId, offset } } });
  const { id } = lineWith(ben, "Two");
  type(ben, "before after", id, 3);
  caret("notes", 0);
  expect(ben.run("deleteBackward").ok).toBe(true);
  caret(id, 10);
  expect(ben.run("splitBlock").ok).toBe(true);
  expect(linesOf(ben)).toEqual(["Title", "Twobefore ", "afterNotes"]);
  expect(session.cancel().ok).toBe(true);
  expect(copies.lines()).toEqual(["Title", "before ", "afterNotes"]);
});

it("shows a line from a nested list in the same place to everyone, in whatever order two people's words arrive", () => {
  const texts = ["- one\n  - two\n\n", "- one\n  - two\n\n# three\n\n", "> - one\n> - two\n\nafter\n\n", "- one\n  - two\n    - three\n\n", "> > two\n\n"];
  const orders = [[1, 2], [2, 1]] as const;
  for (const mode of modeNames) for (const markdown of texts) for (const [first, second] of orders) for (const isAtStart of [false, true]) {
    const copies = new Copies(3, (i) => i + 1, [p("title", "Title"), { id: "list", type: "bullet_list", children: [{ id: "item", type: "list_item", children: [p("own", "own")] }] }, p("notes", "Notes")]);
    const [ana, ben, cy] = copies.editors as [Editor, Editor, Editor];
    const session = drafting(ana, mode);
    expect(session.push(`${markdown}end\n\n`).ok).toBe(true);
    copies.sync();
    const { id } = lineWith(ben, "two");
    type(ben, "X", id, isAtStart ? 0 : 3);
    type(cy, "Z", id, 3);
    expect(session.cancel().ok).toBe(true);
    copies.sync([0, first]);
    copies.sync([0, second]);
    const lines = copies.lines();
    expect(lines, markdown).toEqual(["Title", expect.stringMatching(/^(XZ|ZX)$/), "own", "Notes"]);
  }
});

it("keeps words typed in a suggested answer when someone rejects it, also when they did so offline and it was cancelled too", () => {
  for (const isCancelled of [true, false]) {
    const { copies, ana, ben, session } = drafted("suggested", "One\n\n- Two\n- Three\n\nFour\n\n", 3);
    const cy = copies.editors[2]!;
    const { suggestion } = findBlock(cy.doc, session.blockIds[0]!)!.suggestion!;
    expect(cy.run("rejectSuggestion", { suggestion }).ok).toBe(true);
    expect(linesOf(cy)).toEqual(["Title", "Notes"]);
    type(ben, "mine", lineWith(ben, "Two").id, 3);
    if (isCancelled) {
      expect(session.cancel().ok).toBe(true);
      copies.sync([0, 1]);
      type(ana, " and more", lineWith(ana, "mine").id, 4);
      copies.sync([0, 1]);
    }
    expect(copies.lines()).toEqual(["Title", isCancelled ? "mine and more" : "mine", "Notes"]);
    expect(findSuggestions(ana.doc)).toEqual([]);
  }
});

it("undo of a cancelled answer of one's own still takes in what someone typed meanwhile", () => {
  for (const isKnown of [false, true]) {
    const { copies, ana, ben, session } = drafted("the person's own", "One\n\nTwo\n\n");
    type(ben, "mine", lineWith(ben, "Two").id, 3);
    expect(session.cancel().ok).toBe(true);
    if (isKnown) copies.sync();
    ana.run("redo");
    expect(copies.lines().join("|")).toContain("mine");
  }
});

it("a deletion by a person takes what someone else types there with it, as before", () => {
  const { copies, ana, ben } = drafted("the agent's own", "One\n\n");
  const { id } = lineWith(ben, "One");
  type(ben, "mine", id, 3);
  expect(ana.apply({ ops: [{ type: "remove_block", blockId: id }], actor: ana.actor }).ok).toBe(true);
  expect(copies.lines()).toEqual(["Title", "Notes"]);
  expect(findBlock(ben.doc, id)).toBeUndefined();
});

const step = fc.record({ who: fc.nat(2), what: fc.constantFrom("type", "type", "type", "undo", "redo", "sync", "cancel", "enter", "join"), line: fc.nat(), at: fc.nat() });
const draft = fc.constantFrom("One\n\nTwo\n\nThree\n\n", "- One\n- Two\n\nThree\n\n", "# One\n\n> Two\n\n", "| A | B |\n| --- | --- |\n| c | d |\n\nE\n\n");

it("everyone ends the same, whoever was offline, and typed words stay", () => {
  fc.assert(
    fc.property(fc.constantFrom(...modeNames), fc.constantFrom(2, 3), draft, fc.boolean(), fc.array(step, { minLength: 3, maxLength: 16 }), (mode, people, markdown, isReversed, steps) => {
      const copies = new Copies(people, (i) => (isReversed ? people - i : i + 1));
      const session = drafting(copies.editors[0]!, mode);
      expect(session.push(markdown).ok).toBe(true);
      copies.sync();
      const typed: string[] = [];
      let canLoseWords = false;
      steps.forEach(({ who, what, line, at }, i) => {
        const person = who % people;
        const editor = copies.editors[person]!;
        const lines = [...textBlocks(editor.doc)];
        const block = lines[line % lines.length]!;
        const length = contentText(block.content!).length;
        if (what === "type") {
          typed.push(`<${i}>`);
          type(editor, `<${i}>`, block.id, at % 2 ? length : 0);
        } else if (what === "sync") copies.sync([person, (person + 1) % people]);
        else if (what === "cancel") session.cancel();
        else {
          canLoseWords = true;
          const point = { blockId: block.id, offset: what === "join" ? 0 : at % (length + 1) };
          if (what === "enter" || what === "join") editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point, head: point } });
          editor.run(what === "enter" ? "splitBlock" : what === "join" ? "deleteBackward" : what);
        }
      });
      session.cancel();
      const text = copies.lines().join("\n");
      if (!canLoseWords) for (const word of typed) expect(text).toContain(word);
    }),
    { numRuns: propertyRuns() },
  );
}, 60_000);
