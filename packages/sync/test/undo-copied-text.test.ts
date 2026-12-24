// Undoing a suggested paste or drag after someone else took away the text it struck, with everyone on their own copy (#1120).
import fc from "fast-check";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { createEditor, findBlockSuggestions, findSuggestions, textBlocks, type Block, type Editor } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";

type Place = readonly [line: number, offset: number];
const [ann, ben] = [0, 1];

const line = (id: string, text: string, isBold = false): Block => ({ id, type: "paragraph", content: [{ text, ...(isBold ? { marks: [{ type: "bold" }] } : {}) }] });
const code = (id: string, text: string): Block => ({ id, type: "code_block", content: [{ text }] });
const list = (id: string, ...lines: Block[]): Block => ({ id, type: "bullet_list", children: lines.map((child, i) => ({ id: `${id}-item${i}`, type: "list_item", children: [child] })) });
/** Bold can't go in code, so what follows the caret in a bold line is struck there and copied after this. */
const listAndCode = [list("l", line("x", "A")), code("c", "B")];

const textOf = (block: Block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "*")).join("");

/** Two people on one document. Each edit reaches the other before the next one. */
class Session {
  private readonly people: readonly { readonly editor: Editor; readonly ydoc: Y.Doc }[];

  constructor(...blocks: Block[]) {
    const first = new Y.Doc();
    bindYDoc(first, { onRemoteTransaction: () => {} }).applyOperations(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
    this.people = ["ann", "ben"].map((id) => {
      const ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(first));
      const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id } });
      bindEditor(ydoc, editor);
      return { editor, ydoc };
    });
  }

  /** The text of each line, the same for both. */
  get lines(): string[] {
    const [mine, theirs] = this.people.map(({ editor }) => [...textBlocks(editor.doc)].map(textOf));
    expect(theirs).toEqual(mine);
    return mine!;
  }

  /** The ids of the pictures, the same for both. */
  get pictures(): string[] {
    const [mine, theirs] = this.people.map(({ editor }) => editor.doc.blocks.filter(({ type }) => type === "image").map(({ id }) => id));
    expect(theirs).toEqual(mine);
    return mine!;
  }

  at([index, offset]: Place): { blockId: string; offset: number } {
    return { blockId: [...textBlocks(this.people[0]!.editor.doc)][index]!.id, offset };
  }

  /** Runs a command with a selection, as a suggestion or directly. */
  run(who: number, how: "suggests" | "does", command: string, args?: Readonly<Record<string, unknown>>, from: Place = [0, 0], to: Place = from): void {
    const { editor } = this.people[who]!;
    expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: this.at(from), head: this.at(to) }, addToHistory: false }).ok).toBe(true);
    editor.run("setSuggesting", { on: how === "suggests" });
    editor.run(command, args);
    editor.run("setSuggesting", { on: false });
    this.deliver();
  }

  resolve(who: number, command: "acceptSuggestions" | "rejectSuggestions"): void {
    const { editor } = this.people[who]!;
    const suggestions = [...new Set([...findSuggestions(editor.doc).map(({ id }) => id), ...findBlockSuggestions(editor.doc).map(({ suggestion }) => suggestion)])];
    if (suggestions.length > 0) editor.run(command, { suggestions });
    this.deliver();
  }

  replay(who: number, mode: "undo" | "redo"): void {
    this.people[who]!.editor.run(mode);
    this.deliver();
  }

  private deliver(): void {
    for (const from of this.people) for (const to of this.people) if (from !== to) Y.applyUpdate(to.ydoc, Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc)));
  }
}

it("leaves what is left of the copy when someone else deleted the struck text and part of the copy", () => {
  const session = new Session(list("list", line("a", "0123", true), line("b", "4567")));
  session.run(ann, "suggests", "insertContent", { blocks: listAndCode }, [0, 1]);
  expect(session.lines).toEqual(["0123", "A", "B123", "4567"]);
  session.run(ben, "does", "deleteBackward", undefined, [0, 1], [2, 3]);
  expect(session.lines).toEqual(["03", "4567"]);
  session.replay(ann, "undo");
  expect(session.lines).toEqual(["03", "4567"]);
});

it("leaves a dragged picture where it went once someone else accepted the drag, and takes the copy out while the original is there", () => {
  for (const isAccepted of [true, false]) {
    const session = new Session(line("a", "0123"), { id: "p", type: "image", attrs: { src: "https://example.com/a.png" } }, line("b", "4567"), line("c", "89"));
    session.run(ann, "suggests", "moveContent", { anchor: session.at([0, 0]), head: session.at([1, 4]), to: session.at([2, 1]) });
    if (isAccepted) session.resolve(ben, "acceptSuggestions");
    session.replay(ann, "undo");
    expect(session.pictures.map((id) => id === "p")).toEqual([!isAccepted]);
  }
});

it("leaves the rest of the line in the pasted code once someone else accepted the paste", () => {
  const session = new Session(list("list", line("a", "0123", true), line("b", "4567")));
  session.run(ann, "suggests", "insertContent", { blocks: listAndCode }, [0, 1]);
  session.resolve(ben, "acceptSuggestions");
  session.replay(ann, "undo");
  expect(session.lines).toEqual(["0", "123", "4567"]);
});

it("leaves dragged text where it went once someone else accepted the drag", () => {
  const session = new Session(line("a", "0123"), line("b", "4567"));
  session.run(ann, "suggests", "moveContent", { anchor: session.at([0, 1]), head: session.at([0, 3]), to: session.at([1, 2]) });
  session.resolve(ben, "acceptSuggestions");
  session.replay(ann, "undo");
  expect(session.lines).toEqual(["03", "451267"]);
});

const fraction = fc.nat(99).map((n) => n / 100);
const place = fc.tuple(fraction, fraction);
const stepArb = fc.record({ who: fc.constantFrom(ann, ben), kind: fc.constantFrom("paste", "drag", "delete", "delete", "accept", "accept", "reject", "undo", "undo", "undo", "redo"), which: fc.nat(99), from: place, to: place, caret: place });
type Step = typeof stepArb extends fc.Arbitrary<infer T> ? T : never;
/** Anything in any order, or a suggestion that is taken back and made again, accepted by the other person and undone, with a few other steps between. */
const stepsArb = fc.oneof(
  fc.array(stepArb, { minLength: 3, maxLength: 8 }),
  fc.tuple(stepArb, fc.constantFrom("paste" as const, "drag" as const), fc.array(fc.tuple(stepArb, fc.constantFrom("paste" as const, "delete" as const)).map(([step, kind]): Step => ({ ...step, kind })), { maxLength: 1 }), fc.array(stepArb, { maxLength: 1 })).map(([step, suggested, before, after]): Step[] => {
    const other = step.who === ann ? ben : ann;
    return [{ ...step, kind: suggested }, ...before, { ...step, kind: "undo" }, { ...step, kind: "redo" }, ...after, { ...step, who: other, kind: "accept" }, { ...step, kind: "undo" }];
  }),
);
const pastes: readonly (readonly Block[])[] = [listAndCode, [line("x", "A"), code("c", "B")], [code("c", "B")], [line("x", "A"), line("y", "B")]];

it("never takes the last of the original text away with an undo, whatever two people suggest, accept, reject and take back", () => {
  fc.assert(
    fc.property(fc.boolean(), fc.boolean(), stepsArb, (inList, isBold, steps) => {
      const lines = [line("a", "0123", isBold), line("b", "4567"), line("c", "89")];
      const session = new Session(...(inList ? [list("list", ...lines)] : lines));
      const placeOf = ([index, offset]: readonly [number, number]): Place => {
        const at = Math.floor(index * session.lines.length);
        return [at, Math.floor(offset * (session.lines[at]!.length + 1))];
      };
      // A redo can bring back text someone deleted since. Undoing that redo may take it again.
      const broughtBack = new Set<string>();
      for (const { who, kind, which, from, to, caret } of steps) {
        if (kind === "paste") session.run(who, "suggests", "insertContent", { blocks: pastes[which % pastes.length] }, placeOf(from));
        else if (kind === "drag") session.run(who, "suggests", "moveContent", { anchor: session.at(placeOf(from)), head: session.at(placeOf(to)), to: session.at(placeOf(caret)) });
        else if (kind === "delete") session.run(who, "does", "deleteBackward", undefined, placeOf(from), placeOf(to));
        else if (kind === "accept" || kind === "reject") session.resolve(who, `${kind}Suggestions`);
        else {
          const before = session.lines.join("|");
          session.replay(who, kind);
          const after = session.lines.join("|");
          if (kind === "redo") for (const letter of after) if (!before.includes(letter)) broughtBack.add(letter);
          if (kind === "undo") for (const letter of before.replace(/[^0-9]/g, "")) if (!broughtBack.has(letter)) expect(after, `${before} → ${after}`).toContain(letter);
        }
      }
    }),
    { numRuns: propertyRuns() },
  );
});
