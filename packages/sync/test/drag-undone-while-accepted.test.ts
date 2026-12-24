// Taking a suggested drag back while others accept it, before either hears of the other (#1317).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createEditor, findBlockSuggestions, findSuggestions, textBlocks, type Block, type Editor } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";

type Place = readonly [line: number, offset: number];
const [ann, ben, cat, dan] = [0, 1, 2, 3];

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
      const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id: ["ann", "ben", "cat", "dan"][who]! } });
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

const shuffled = (updates: Uint8Array[]): Uint8Array[] => [...updates, ...updates].reverse();

describe.each(drags)("a suggested drag %s", (_name, blocks, from, to, place) => {
  for (const [how, takeBack] of Object.entries(takesBack)) {
    for (const [order, deliverFirst] of Object.entries(orders)) {
      it(`is back where it was after a concurrent ${how}, ${order}`, () => {
        const session = new Session(blocks);
        const before = session.lines;
        session.drag(from, to, place);
        takeBack(session);
        session.resolve(ben, "acceptSuggestions");
        deliverFirst(session);
        session.deliverAll();
        expect(session.lines).toEqual(before);
      });
    }

    it(`is back once when three accepted it during the ${how}, whoever hears first`, () => {
      for (const hearsFirst of [ann, ben, cat, dan]) {
        const session = new Session(blocks, 4);
        const before = session.lines;
        session.drag(from, to, place);
        takeBack(session);
        for (const who of [ben, cat, dan]) session.resolve(who, "acceptSuggestions");
        session.deliver(hearsFirst);
        session.deliverAll(shuffled);
        expect(session.lines).toEqual(before);
      }
    });
  }
});

describe("a drag taken back while someone accepted it", () => {
  const drag = (session: Session): void => session.drag([0, 4], [0, 9], [1, 5]);
  const race = (session: Session): void => {
    drag(session);
    session.people[ann]!.editor.run("undo");
    session.resolve(ben, "acceptSuggestions");
  };
  const type = (session: Session, who: number, place: Place, text: string): void => {
    session.select(who, place);
    expect(session.people[who]!.editor.run("insertText", { text }).ok).toBe(true);
  };
  /** The updates `who` got so far, as one. */
  const asOne = (updates: Uint8Array[]): Uint8Array[] => (updates.length > 0 ? [Y.mergeUpdates(updates)] : []);

  it("is only put back when its text is gone from both places, and nothing typed there goes", () => {
    for (const [change, expected] of [
      [(session: Session) => type(session, ann, [1, 7], "XY"), "Call miXYlk Sam"],
      [(session: Session) => (session.select(ann, [1, 5], [1, 7]), session.people[ann]!.editor.run("deleteBackward")), "Call lk Sam"],
    ] as const) {
      for (const order of [asOne, shuffled]) {
        const session = new Session(three);
        drag(session);
        session.resolve(ben, "acceptSuggestions");
        const { editor } = session.people[ann]!;
        expect(editor.run("rejectSuggestion", { suggestion: findSuggestions(editor.doc).find(({ deletions }) => deletions.length > 0)!.id }).ok).toBe(true);
        change(session);
        session.deliverAll(order);
        expect(session.lines).toEqual(["Buy today", expected, "End"]);
      }
    }
  });

  it("keeps what others typed in the lines it struck and where it went", () => {
    const lines = [line("a", "abcd"), line("b", "efgh"), line("c", "ijkl"), line("d", "mn")];
    for (const place of [[0, 1], [3, 1]] as const) {
      for (const at of [[0, 0], [1, 2], [2, 4], [3, 0], [3, 1]] as const) {
        for (const order of [asOne, shuffled]) {
          const session = new Session(lines, 3);
          session.drag([0, 3], [2, 1], place);
          type(session, cat, at, "XYZ");
          session.resolve(ann, "rejectSuggestions");
          session.resolve(ben, "acceptSuggestions");
          session.deliverAll(order);
          expect(session.lines.join("|"), `${place} ${at}`).toContain("XYZ");
        }
      }
    }
  });

  it("keeps what the one who accepted typed in it", () => {
    const session = new Session(three);
    race(session);
    type(session, ben, [1, 7], "XY");
    session.deliverAll();
    expect(session.lines).toEqual(["Buy milk today", "Call XYSam", "End"]);
  });

  it("leaves carets where they were", () => {
    const session = new Session(three);
    race(session);
    for (const who of [ann, ben]) session.select(who, [2, 2]);
    session.deliverAll();
    for (const { editor } of session.people) expect(editor.selection).toEqual({ kind: "text", anchor: { blockId: "c", offset: 2 }, head: { blockId: "c", offset: 2 } });
  });

  it("isn't put back by someone who can't write", () => {
    const session = new Session(three, 2, () => false);
    race(session);
    session.deliverAll();
    expect(session.lines).toEqual(["Buy today", "Call Sam", "End"]);
  });

  it("is there once when the accept was undone before the other change arrived", () => {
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

  it("stays deleted when someone who knew it was taken back deletes it", () => {
    const session = new Session(three);
    drag(session);
    session.people[ann]!.editor.run("undo");
    session.deliverAll();
    session.select(ben, [0, 4], [0, 9]);
    session.people[ben]!.editor.run("deleteBackward");
    session.deliverAll();
    expect(session.lines).toEqual(["Buy today", "Call Sam", "End"]);
  });

  it("goes back for each of two drags", () => {
    const session = new Session(four);
    const before = session.lines;
    session.drag([0, 0], [0, 3], [3, 3]);
    session.drag([1, 0], [1, 3], [2, 0]);
    session.resolve(ann, "rejectSuggestions");
    session.resolve(ben, "acceptSuggestions");
    session.deliverAll();
    expect(session.lines).toEqual(before);
  });

  it("the next undo and redo of each never leave it nowhere", () => {
    for (const how of ["undo", "reject"] as const) {
      for (const who of [ann, ben]) {
        const session = new Session(three);
        drag(session);
        takesBack[how](session);
        session.resolve(ben, "acceptSuggestions");
        session.deliverAll();
        const { editor } = session.people[who]!;
        for (const command of who === ann && how === "undo" ? (["redo", "undo"] as const) : (["undo", "redo"] as const)) {
          const isDone = editor.run(command).ok;
          session.deliverAll();
          process.env.SHOW && process.stdout.write(`${how} ${["ann", "ben"][who]} ${command} ${isDone} ${JSON.stringify(marked(session))}\n`);
          expect(session.lines.join("|")).toContain("milk ");
        }
      }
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
});

it("brings any drag back, whatever its ends and place, and however the changes arrive", () => {
  const texts = ["0123", "4567", "89"];
  const placeArb = fc.nat(2).chain((index) => fc.nat(texts[index]!.length).map((offset): Place => [index, offset]));
  const isBefore = (a: Place, b: Place): boolean => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
  fc.assert(
    fc.property(fc.boolean(), placeArb, placeArb, placeArb, fc.constantFrom("undo" as const, "reject" as const), fc.constantFrom(2, 3, 4), fc.boolean(), (inList, one, other, place, how, count, isReversed) => {
      const [from, to] = isBefore(one, other) ? [one, other] : [other, one];
      fc.pre(isBefore(from, to) && !(isBefore(from, place) && isBefore(place, to)) && place.join() !== from.join() && place.join() !== to.join());
      // Without letters of the lines at its ends, nothing stored says that the drag was taken back.
      fc.pre(from[0] === to[0] || from[1] < texts[from[0]]!.length || to[1] > 0);
      const lines = texts.map((text, i) => line(["a", "b", "c"][i]!, text));
      const session = new Session(inList ? [list("l", ...lines)] : lines, count);
      const before = session.lines;
      session.drag(from, to, place);
      takesBack[how](session);
      for (let who = 1; who < count; who++) session.resolve(who, "acceptSuggestions");
      session.deliverAll(isReversed ? shuffled : undefined);
      expect(session.lines).toEqual(before);
    }),
    { numRuns: propertyRuns() },
  );
});
