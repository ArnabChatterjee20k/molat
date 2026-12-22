import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { applyTransaction, createState, discardHistoryStep, runCommand, textBlocks } from "../src/index.ts";
import type { Actor, AppliedTransaction, Block, EditorState, Operation, Point, Result } from "../src/index.ts";
import { replay } from "../src/commands.ts";
import { historyOf } from "../src/history.ts";

// Undo when other people's Enters, joins and undos arrive as plain remote changes, which don't
// say what they take back (#741). Everyone has a state, and so a history, of their own.

const paths = ["auto", "mapped"] as const;
type Path = (typeof paths)[number];

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const textOf = (block: Block) => block.content!.map((inline) => ("text" in inline ? inline.text : "")).join("");

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

class Session {
  private readonly people: { readonly actor: Actor; state: EditorState }[];
  private readonly path: Path;
  private time = 0;

  constructor(path: Path, names: readonly string[], ...texts: string[]) {
    this.path = path;
    this.people = names.map((id) => ({ actor: { kind: "user", id }, state: createState({ doc: { blocks: texts.map((text, i) => paragraph(`p${i}`, text)) } }) }));
  }

  /** The lines, the same for everyone. */
  get lines(): string[] {
    const [mine, ...others] = this.people.map(({ state }) => [...textBlocks(state.doc)].map(textOf));
    for (const theirs of others) expect(theirs).toEqual(mine);
    return mine!;
  }

  get size(): number {
    return this.people.length;
  }

  hasStep(who: number, mode: "undo" | "redo"): boolean {
    const { actor, state } = this.people[who]!;
    return historyOf(state.history, actor)[mode].length > 0;
  }

  run(who: number, command: "splitBlock" | "deleteBackward" | "insertText", from: [line: number, offset: number], to = from, text?: string): void {
    const { actor, state } = this.people[who]!;
    const blocks = [...textBlocks(state.doc)];
    const at = ([line, offset]: [number, number]): Point => ({ blockId: blocks[line]!.id, offset });
    const selected = must(applyTransaction(state, { ops: [], actor, selectionAfter: { kind: "text", anchor: at(from), head: at(to) } })).state;
    this.share(who, must(runCommand(selected, command, text === undefined ? undefined : { text }, actor, { time: (this.time += 5000) })));
  }

  /** Undoes or redoes, or drops a step that no longer applies, as the editor does. */
  replay(who: number, mode: "undo" | "redo"): "done" | "refused" {
    const person = this.people[who]!;
    const result = replay(person.state, person.actor, mode, { time: (this.time += 5000) }, this.path);
    if (result.ok) {
      this.share(who, result.value);
      return "done";
    }
    expect(result.error.code).toBe(`${mode}_conflict`);
    person.state = discardHistoryStep(person.state, person.actor, mode);
    return "refused";
  }

  private share(who: number, { state, transaction }: AppliedTransaction): void {
    this.people.forEach((person, i) => {
      person.state = i === who ? state : must(applyTransaction(person.state, { ops: transaction.ops.map(asSent), actor: transaction.actor, addToHistory: false }, { time: this.time })).state;
    });
  }
}

/** An op without what applying it filled in, as others receive it. */
function asSent(op: Operation): Operation {
  if (op.type === "merge_block") return { type: op.type, blockId: op.blockId, intoBlockId: op.intoBlockId };
  if (op.type === "move_block") return { type: op.type, blockId: op.blockId, parentId: op.parentId, index: op.index };
  if (op.type === "remove_inline") return { type: op.type, blockId: op.blockId, offset: op.offset, length: op.length };
  return op.type === "remove_block" ? { type: op.type, blockId: op.blockId } : op;
}

const [ana, ben] = [0, 1];

describe.each(paths)("undo after someone else undid a join (%s)", (path) => {
  it("joins the line an Enter made, after someone joined it higher up and took that back", () => {
    const session = new Session(path, ["ana", "ben"], "abcd", "efgh");
    session.run(ana, "splitBlock", [1, 1]);
    session.run(ben, "deleteBackward", [1, 0]);
    expect(session.lines).toEqual(["abcde", "fgh"]);
    session.replay(ben, "undo");
    expect(session.lines).toEqual(["abcd", "e", "fgh"]);
    expect(session.replay(ana, "undo")).toBe("done");
    expect(session.lines).toEqual(["abcd", "efgh"]);
  });

  it("redoes a join after someone joined the line above it and took that back", () => {
    const session = new Session(path, ["ana", "ben"], "abcd", "efgh", "ijkl");
    session.run(ana, "deleteBackward", [2, 0]);
    session.replay(ana, "undo");
    session.run(ben, "deleteBackward", [1, 0]);
    session.replay(ben, "undo");
    expect(session.lines).toEqual(["abcd", "efgh", "ijkl"]);
    expect(session.replay(ana, "redo")).toBe("done");
    expect(session.lines).toEqual(["abcd", "efghijkl"]);
  });

  it("keeps the text in order when a join is undone after someone deleted across it and took that back", () => {
    const session = new Session(path, ["ana", "ben"], "abcd", "efgh", "ijkl");
    session.run(ana, "deleteBackward", [2, 0]);
    session.run(ben, "deleteBackward", [0, 0], [1, 5]);
    expect(session.lines).toEqual(["jkl"]);
    session.replay(ben, "undo");
    expect(session.lines).toEqual(["abcd", "efghijkl"]);
    session.replay(ana, "undo");
    // The line comes apart where the deletion was, not where it was joined: that takes knowing where removed text sat (#682).
    expect(session.lines.join("")).toBe("abcdefghijkl");
  });

  it("puts a line back below the one it was joined to, whatever order two joins are undone in", () => {
    const session = new Session(path, ["ana", "ben"], "abcd", "efgh", "ijkl");
    session.run(ana, "deleteBackward", [2, 0]);
    session.run(ben, "deleteBackward", [1, 0]);
    session.replay(ana, "undo");
    expect(session.lines).toEqual(["abcdefgh", "ijkl"]);
    session.replay(ben, "undo");
    expect(session.lines).toEqual(["abcd", "efgh", "ijkl"]);
  });
});

/** People press Enter, join lines, type, undo and maybe redo. Returns the first thing that went wrong. */
function firstProblem(seed: number, count: number, path: Path, withRedo: boolean): string | null {
  let random = seed >>> 0 || 1;
  const upTo = (max: number) => {
    random ^= random << 13;
    random ^= random >>> 17;
    random ^= random << 5;
    return Math.floor(((random >>> 0) / 4294967296) * (max + 1));
  };
  const start = "0123456789";
  const session = new Session(path, ["ana", "ben", "cy"].slice(0, 2 + upTo(1)), "0123", "4567", "89");
  // Every two letters keep the order they were first seen in.
  const seen = new Set<string>();
  const problemAfter = (what: string): string | null => {
    const text = session.lines.join("");
    for (const letter of start) if (!text.includes(letter)) return `${what} lost ${letter}: ${session.lines.join("/")}`;
    // A redo can put a letter back on the other side of one typed there since: either order is right.
    if (withRedo) return null;
    for (let i = 0; i < text.length; i++) {
      for (let j = i + 1; j < text.length; j++) {
        if (!seen.has(text[j]! + text[i]!)) seen.add(text[i]! + text[j]!);
        else return `${what} swapped ${text[j]} and ${text[i]}: ${session.lines.join("/")}`;
      }
    }
    return null;
  };
  let typed = 0;
  let problem = problemAfter("start");
  for (let i = 0; i < count && !problem; i++) {
    const who = upTo(session.size - 1);
    const lines = session.lines;
    const line = upTo(lines.length - 1);
    const offset = upTo(lines[line]!.length);
    const action = upTo(9);
    if (action < 3) session.run(who, "splitBlock", [line, offset]);
    else if (action < 6) {
      if (line > 0) session.run(who, "deleteBackward", [line, 0]);
    } else if (action < 7) session.run(who, "insertText", [line, offset], undefined, String.fromCodePoint(0x4e00 + typed++));
    else {
      const mode = withRedo && action === 9 ? "redo" : "undo";
      if (session.hasStep(who, mode)) session.replay(who, mode);
    }
    problem = problemAfter(`step ${i}`);
  }
  for (let who = 0; who < session.size; who++) while (!problem && session.hasStep(who, "undo")) {
    session.replay(who, "undo");
    problem = problemAfter("undoing");
  }
  return problem;
}

describe("people pressing Enter, joining lines, typing and undoing on their own copies (property)", () => {
  it.each(paths)("no text is lost or changes order (%s)", (path) => {
    fc.assert(fc.property(fc.integer(), fc.integer({ min: 1, max: 20 }), (seed, count) => void expect(firstProblem(seed, count, path, false)).toBeNull()), { numRuns: propertyRuns() });
  }, 60_000);

  it.each(paths)("no text is lost with redo as well (%s)", (path) => {
    fc.assert(fc.property(fc.integer(), fc.integer({ min: 1, max: 20 }), (seed, count) => void expect(firstProblem(seed, count, path, true)).toBeNull()), { numRuns: propertyRuns() });
  }, 60_000);
});
