// Taking a suggested drag back while someone else accepts it, before either hears of the other (#1317).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createEditor, findBlockSuggestions, findSuggestions, textBlocks, type Block, type Editor } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";

type Place = readonly [line: number, offset: number];
const [ann, ben, cat] = [0, 1, 2];

const line = (id: string, text: string): Block => ({ id, type: "paragraph", content: text === "" ? [] : [{ text }] });
const list = (id: string, ...lines: Block[]): Block => ({ id, type: "bullet_list", children: lines.map((child, i) => ({ id: `${id}-item${i}`, type: "list_item", children: [child] })) });
const textOf = (block: Block): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "*")).join("");
const linesOf = (editor: Editor): string[] => [...textBlocks(editor.doc)].map(textOf);

interface Person {
  readonly editor: Editor;
  readonly ydoc: Y.Doc;
  /** Updates of others this person hasn't heard of. */
  waiting: Uint8Array[];
}

/** People on one document, whose changes wait until they are delivered. */
class Session {
  readonly people: readonly Person[];

  constructor(blocks: readonly Block[], count = 2, canWrite: (who: number) => boolean = () => true) {
    const first = new Y.Doc();
    bindYDoc(first, { onRemoteTransaction: () => {} }).applyOperations(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
    this.people = Array.from({ length: count }, (_, who) => {
      const ydoc = new Y.Doc();
      // In the reverse order of the people, so that who comes first isn't who has the lowest id.
      ydoc.clientID = 1000 - who;
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(first));
      const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id: ["ann", "ben", "cat"][who]! } });
      bindEditor(ydoc, editor, { canWrite: canWrite(who) });
      const person: Person = { editor, ydoc, waiting: [] };
      ydoc.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin !== "delivery") for (const other of this.people) if (other !== person) other.waiting.push(update);
      });
      return person;
    });
  }

  at([index, offset]: Place, who = ann): { blockId: string; offset: number } {
    return { blockId: [...textBlocks(this.people[who]!.editor.doc)][index]!.id, offset };
  }

  drag(from: Place, to: Place, place: Place): void {
    const { editor } = this.people[ann]!;
    editor.run("setSuggesting", { on: true });
    expect(editor.run("moveContent", { anchor: this.at(from), head: this.at(to), to: this.at(place) }).ok).toBe(true);
    editor.run("setSuggesting", { on: false });
    this.deliverAll();
  }

  resolve(who: number, command: "acceptSuggestions" | "rejectSuggestions"): void {
    const { editor } = this.people[who]!;
    const suggestions = [...new Set([...findSuggestions(editor.doc).map(({ id }) => id), ...findBlockSuggestions(editor.doc).map(({ suggestion }) => suggestion)])];
    expect(editor.run(command, { suggestions }).ok).toBe(true);
  }

  select(who: number, from: Place, to: Place = from): void {
    const { editor } = this.people[who]!;
    expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: this.at(from, who), head: this.at(to, who) }, addToHistory: false }).ok).toBe(true);
  }

  /** Gives one person what the others did so far. */
  deliver(who: number, order: (updates: Uint8Array[]) => Uint8Array[] = (updates) => updates): void {
    const person = this.people[who]!;
    const updates = order(person.waiting);
    person.waiting = [];
    for (const update of updates) Y.applyUpdate(person.ydoc, update, "delivery");
  }

  deliverAll(order?: (updates: Uint8Array[]) => Uint8Array[]): void {
    for (let round = 0; this.people.some(({ waiting }) => waiting.length > 0); round++) {
      expect(round, "people keep answering each other").toBeLessThan(10);
      for (const who of this.people.keys()) this.deliver(who, order);
    }
  }

  /** The text of each line, the same for everyone and in what is stored. */
  get lines(): string[] {
    const [first, ...others] = this.people.map(({ editor }) => editor.doc);
    for (const other of others) expect(other).toEqual(first);
    for (const { ydoc, editor } of this.people) expect(readDoc(ydoc)).toEqual(editor.doc);
    return linesOf(this.people[0]!.editor);
  }
}

const three = [line("a", "Buy milk today"), line("b", "Call Sam"), line("c", "End")];
const four = [line("a", "One"), line("b", "Two"), line("c", "Three"), line("d", "End")];
const drags: readonly (readonly [name: string, blocks: readonly Block[], from: Place, to: Place, place: Place])[] = [
  ["within a line", three, [0, 4], [0, 9], [1, 5]],
  ["to the end of a line", three, [0, 4], [0, 9], [1, 8]],
  ["within one line", three, [0, 4], [0, 9], [0, 14]],
  ["up", three, [1, 5], [1, 8], [0, 4]],
  ["a whole line", three, [0, 0], [1, 0], [2, 0]],
  ["across lines", three, [0, 4], [1, 5], [2, 1]],
  ["lines between", four, [0, 1], [2, 2], [3, 1]],
  ["a whole item", [list("l", ...three)], [0, 0], [1, 0], [2, 0]],
  ["within an item", [list("l", ...three)], [0, 4], [0, 9], [1, 5]],
  ["across items", [list("l", ...three)], [0, 4], [1, 5], [2, 1]],
  ["items between", [list("l", ...four)], [0, 0], [2, 2], [3, 1]],
];
const takesBack = { undo: (session: Session) => void session.people[ann]!.editor.run("undo"), reject: (session: Session) => session.resolve(ann, "rejectSuggestions") };
const orders = { "both at once": () => {}, "taken back first": (session: Session) => session.deliver(ben), "accepted first": (session: Session) => session.deliver(ann) };

describe.each(drags)("a suggested drag %s", (_name, blocks, from, to, place) => {
  const accepted = (): string[] => {
    const session = new Session(blocks);
    session.drag(from, to, place);
    session.resolve(ben, "acceptSuggestions");
    session.deliverAll();
    return session.lines;
  };

  for (const [how, takeBack] of Object.entries(takesBack)) {
    for (const [order, deliverFirst] of Object.entries(orders)) {
      it(`is where it was accepted after a concurrent ${how}, ${order}`, () => {
        const session = new Session(blocks);
        session.drag(from, to, place);
        takeBack(session);
        session.resolve(ben, "acceptSuggestions");
        deliverFirst(session);
        session.deliverAll();
        expect(session.lines).toEqual(accepted());
      });
    }

    it(`is there once when two accepted it during the ${how}`, () => {
      for (const hearsFirst of [ann, ben, cat]) {
        const session = new Session(blocks, 3);
        session.drag(from, to, place);
        takeBack(session);
        session.resolve(ben, "acceptSuggestions");
        session.resolve(cat, "acceptSuggestions");
        session.deliver(hearsFirst);
        session.deliverAll((updates) => [...updates].reverse());
        expect(session.lines).toEqual(accepted());
      }
    });
  }
});

describe("text put back after a drag was taken back while someone accepted it", () => {
  const race = (session: Session): void => {
    session.drag([0, 4], [0, 9], [1, 5]);
    session.people[ann]!.editor.run("undo");
    session.resolve(ben, "acceptSuggestions");
  };

  it("is there once however late, repeated or shuffled the changes arrive", () => {
    const session = new Session(three, 3);
    race(session);
    session.resolve(cat, "acceptSuggestions");
    session.deliverAll((updates) => [...updates, ...updates].reverse());
    session.deliverAll((updates) => [...updates, ...updates]);
    for (const { ydoc } of session.people) for (const other of session.people) Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other.ydoc), "delivery");
    expect(session.lines).toEqual(["Buy today", "Call milk Sam", "End"]);
  });

  it("keeps what the one who accepted changed in it since, and what they typed there", () => {
    const session = new Session(three);
    race(session);
    const { editor } = session.people[ben]!;
    session.select(ben, [1, 7]);
    editor.run("insertText", { text: "XY" });
    session.select(ben, [1, 5], [1, 6]);
    editor.run("deleteBackward");
    expect(linesOf(editor)[1]).toBe("Call iXYlk Sam");
    session.deliverAll();
    expect(session.lines).toEqual(["Buy today", "Call iXYlk Sam", "End"]);
  });

  it("leaves the caret of the one who accepted where it was", () => {
    const session = new Session(three);
    race(session);
    session.select(ben, [2, 2]);
    session.deliverAll();
    expect(session.people[ben]!.editor.selection).toEqual({ kind: "text", anchor: { blockId: "c", offset: 2 }, head: { blockId: "c", offset: 2 } });
  });

  it("isn't written by someone who can't write", () => {
    const session = new Session(three, 2, () => false);
    race(session);
    session.deliverAll();
    expect(session.lines).toEqual(["Buy today", "Call Sam", "End"]);
  });

  it("isn't put back once the one who accepted has deleted it", () => {
    const session = new Session(three);
    race(session);
    session.select(ben, [1, 5], [1, 10]);
    session.people[ben]!.editor.run("deleteBackward");
    session.deliverAll();
    expect(session.lines).toEqual(["Buy today", "Call Sam", "End"]);
  });

  it("isn't put back when the accept was undone before the other change arrived", () => {
    const session = new Session(three);
    race(session);
    session.people[ben]!.editor.run("undo");
    session.deliverAll();
    expect(session.lines).toEqual(["Buy milk today", "Call Sam", "End"]);
  });

  it("is only text of a drag: a suggested deletion that one accepts while the other takes it back stays deleted", () => {
    const session = new Session(three);
    const { editor } = session.people[ann]!;
    session.select(ann, [0, 4], [0, 9]);
    editor.run("setSuggesting", { on: true });
    editor.run("deleteBackward");
    editor.run("setSuggesting", { on: false });
    session.deliverAll();
    editor.run("undo");
    session.resolve(ben, "acceptSuggestions");
    session.deliverAll();
    expect(session.lines).toEqual(["Buy today", "Call Sam", "End"]);
  });

  it("goes back for each of two drags accepted at once", () => {
    const session = new Session(four);
    session.drag([0, 0], [0, 3], [3, 3]);
    session.drag([1, 0], [1, 3], [2, 0]);
    session.resolve(ann, "rejectSuggestions");
    session.resolve(ben, "acceptSuggestions");
    session.deliverAll();
    expect(session.lines).toEqual(["", "", "TwoThree", "EndOne"]);
  });

  it("goes back for two drags next to each other in a list, and with the rest of a line that moved along", () => {
    for (const drags of [[[0, 1, 1, 1, 3, 3], [2, 1, 2, 3, 3, 3]], [[0, 1, 1, 1, 1, 2]]]) {
      const run = (takesBack: boolean): string[] => {
        const session = new Session([list("l", ...four)]);
        for (const [a, b, c, d, e, f] of drags) session.drag([a!, b!], [c!, d!], [e!, f!]);
        if (takesBack) session.resolve(ann, "rejectSuggestions");
        session.resolve(ben, "acceptSuggestions");
        session.deliverAll();
        return session.lines;
      };
      expect(run(true)).toEqual(run(false));
    }
  });

  it("is there once when the drag is taken back and made again during the accept, unless something was typed in it", () => {
    for (const typed of ["", "X"]) {
      const session = new Session(three);
      race(session);
      const [first, second] = session.people as [Person, Person];
      const undone = second.waiting;
      second.waiting = [];
      first.editor.run("redo");
      const again = second.waiting;
      second.waiting = undone;
      session.deliver(ben);
      expect(linesOf(second.editor)).toEqual(["Buy today", "Call milk Sam", "End"]);
      session.select(ben, [1, 7]);
      if (typed) second.editor.run("insertText", { text: typed });
      second.waiting = again;
      session.deliverAll();
      const lines = session.lines;
      expect(lines[1]!.includes("X")).toBe(typed === "X");
      expect(lines.join("|").split("m").length - 1).toBe(typed ? 3 : 2);
    }
  });

  /** The lines, with suggested text as (+new+) and (-struck-). */
  const marked = (session: Session): string[] =>
    [...textBlocks(session.people[ann]!.editor.doc)].map(({ content }) =>
      (content ?? []).map((inline) => {
        const text = "text" in inline ? inline.text : "*";
        const has = (type: string) => inline.marks?.some((mark) => mark.type === type);
        return has("insertion") ? `(+${text}+)` : has("deletion") ? `(-${text}-)` : text;
      }).join(""),
    );

  it("is suggested again by the next undo of the one who accepted, and kept by the redo", () => {
    const session = new Session(three);
    race(session);
    session.deliverAll();
    const { editor } = session.people[ben]!;
    expect(editor.run("undo").ok).toBe(true);
    session.deliverAll();
    expect(session.lines.length).toBe(3);
    expect(marked(session)).toEqual(["Buy (-milk -)today", "Call (+milk +)Sam", "End"]);
    expect(editor.run("redo").ok).toBe(true);
    session.deliverAll();
    expect(session.lines).toEqual(["Buy today", "Call milk Sam", "End"]);
  });

  it("stays when the one who took the drag back makes it again, which suggests the text once more", () => {
    const session = new Session(three);
    race(session);
    session.deliverAll();
    const { editor } = session.people[ann]!;
    expect(editor.run("redo").ok).toBe(true);
    session.deliverAll();
    expect(session.lines.length).toBe(3);
    expect(marked(session)[1]!.replace("(+milk +)", "")).toBe("Call milk Sam");
    expect(marked(session)[1]).toContain("(+milk +)");
    expect(editor.run("undo").ok).toBe(true);
    session.deliverAll();
    expect(session.lines).toEqual(["Buy today", "Call milk Sam", "End"]);
  });
});

it("puts any drag back as it was accepted, whatever its ends and place, and however the changes arrive", () => {
  const texts = ["0123", "4567", "89"];
  const placeArb = fc.nat(2).chain((index) => fc.nat(texts[index]!.length).map((offset): Place => [index, offset]));
  const isBefore = (a: Place, b: Place): boolean => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
  fc.assert(
    fc.property(fc.boolean(), placeArb, placeArb, placeArb, fc.constantFrom("undo" as const, "reject" as const), fc.constantFrom(2, 3), fc.boolean(), (inList, one, other, place, how, count, isReversed) => {
      const [from, to] = isBefore(one, other) ? [one, other] : [other, one];
      fc.pre(isBefore(from, to) && !(isBefore(from, place) && isBefore(place, to)) && place.join() !== from.join() && place.join() !== to.join());
      // Without letters of the lines at its ends, nothing stored says that the drag was taken back.
      fc.pre(from[0] === to[0] || from[1] < texts[from[0]]!.length || to[1] > 0);
      // Into the line it starts in, rejecting writes the rest of that line again, so part of it can be there twice.
      fc.pre(from[0] === to[0] || place[0] !== from[0]);
      const lines = texts.map((text, i) => line(["a", "b", "c"][i]!, text));
      const run = (isTakenBack: boolean): string[] => {
        const session = new Session(inList ? [list("l", ...lines)] : lines, count);
        session.drag(from, to, place);
        if (isTakenBack) takesBack[how](session);
        for (let who = 1; who < count; who++) session.resolve(who, "acceptSuggestions");
        session.deliverAll(isReversed ? (updates) => [...updates, ...updates].reverse() : undefined);
        return session.lines;
      };
      expect(run(true)).toEqual(run(false));
    }),
    { numRuns: propertyRuns() },
  );
});
