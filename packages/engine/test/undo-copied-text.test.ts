// Undoing a suggested paste or drag after someone took away the text it struck: the copy it made is then all that is
// left of those words, and stays (#1120).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyTransaction, createState, discardHistoryStep, findBlockSuggestions, findSuggestions, runCommand, textBlocks } from "../src/index.ts";
import type { Actor, AppliedTransaction, Block, EditorState, Operation, Result, Transaction } from "../src/index.ts";
import { contentLength, contentText } from "../src/inline.ts";
import { replay } from "../src/commands.ts";
import { createSuggestionMode } from "../src/suggest.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

const ann: Actor = { kind: "user", id: "ann" };
const ben: Actor = { kind: "user", id: "ben" };
const ways = (["auto", "mapped"] as const).flatMap((path) => (["one shared history", "a history each"] as const).map((sharing) => [path, sharing] as const));
type Way = (typeof ways)[number];
type Place = readonly [line: number, offset: number];

const line = (id: string, text: string, isBold = false): Block => ({ id, type: "paragraph", content: [{ text, ...(isBold ? { marks: [{ type: "bold" }] } : {}) }] });
const code = (id: string, text: string): Block => ({ id, type: "code_block", content: [{ text }] });
const list = (id: string, ...lines: Block[]): Block => ({ id, type: "bullet_list", children: lines.map((child, i) => ({ id: `${id}-item${i}`, type: "list_item", children: [child] })) });
const boldList = () => list("list", line("a", "0123", true), line("b", "4567"));
/** Bold can't go in code, so what follows the caret in a bold line is struck there and copied after this. */
const listAndCode = [list("l", line("x", "A")), code("c", "B")];

const names: Readonly<Record<string, string>> = { bullet_list: "list", list_item: "item", code_block: "code" };
/** The document in one line, with struck text in brackets, and a rule as - and other blocks without text as P. */
const shown = (blocks: readonly Block[]): string =>
  blocks.map((block) => {
    if (!block.content && !block.children) {
      const sign = block.type === "horizontal_rule" ? "-" : "P";
      return block.suggestion?.kind === "remove" ? `[${sign}]` : sign;
    }
    if (block.children) return `${names[block.type]}(${shown(block.children)})`;
    const text = (block.content ?? []).map((inline) => (inline.marks?.some(({ type }) => type === "deletion") ? `[${contentText([inline])}]` : contentText([inline]))).join("");
    return block.type === "code_block" ? `code(${text})` : text || "_";
  }).join(" ");

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

class Session {
  private readonly path: Way[0];
  private readonly states: EditorState[];
  private time = 0;

  constructor([path, sharing]: Way, ...blocks: Block[]) {
    this.path = path;
    this.states = (sharing === "a history each" ? [ann, ben] : [ann]).map(() => createState({ doc: { blocks } }));
  }

  private indexOf(who: Actor): number {
    return this.states.length > 1 && who === ben ? 1 : 0;
  }

  state(who: Actor = ann): EditorState {
    return this.states[this.indexOf(who)]!;
  }

  get shown(): string {
    const [mine, ...others] = this.states.map(({ doc }) => shown(doc.blocks));
    for (const theirs of others) expect(theirs).toBe(mine);
    return mine!;
  }

  at([index, offset]: Place): { blockId: string; offset: number } {
    return { blockId: [...textBlocks(this.state().doc)][index]!.id, offset };
  }

  /** Runs a command with a selection, as a suggestion or directly. False when it doesn't apply there. */
  run(who: Actor, how: "suggests" | "does", command: string, args?: Readonly<Record<string, unknown>>, from: Place = [0, 0], to: Place = from): boolean {
    const selected = must(applyTransaction(this.state(who), { ops: [], actor: who, selectionAfter: { kind: "text", anchor: this.at(from), head: this.at(to) } })).state;
    const result = runCommand(selected, command, args, who, { time: (this.time += 5000), ...(how === "suggests" ? { suggesting: createSuggestionMode(who, null) } : {}) });
    if (result.ok) this.share(who, result.value);
    return result.ok;
  }

  apply(who: Actor, ops: readonly Operation[]): void {
    this.share(who, must(applyTransaction(this.state(who), { ops, actor: who }, { time: (this.time += 5000) })));
  }

  /** Accepts or rejects every suggestion, or with `only` one of them. */
  resolve(who: Actor, command: "acceptSuggestions" | "rejectSuggestions", only?: number): boolean {
    const { doc } = this.state(who);
    const ids = [...new Set([...findSuggestions(doc).map(({ id }) => id), ...findBlockSuggestions(doc).map(({ suggestion }) => suggestion)])];
    return ids.length > 0 && this.run(who, "does", command, { suggestions: only === undefined ? ids : [ids[only % ids.length]] });
  }

  /** Undoes or redoes, or drops a step that no longer applies, as the editor does. */
  replay(who: Actor, mode: "undo" | "redo"): "done" | "refused" | "nothing" {
    const result = replay(this.state(who), who, mode, { time: (this.time += 5000) }, this.path);
    if (result.ok) {
      this.share(who, result.value);
      return "done";
    }
    if (result.error.code === `nothing_to_${mode}`) return "nothing";
    expect([`${mode}_conflict`, "schema_violation"]).toContain(result.error.code);
    this.states[this.indexOf(who)] = discardHistoryStep(this.state(who), who, mode);
    return "refused";
  }

  private share(who: Actor, { state, transaction }: AppliedTransaction): void {
    const mine = this.indexOf(who);
    this.states.forEach((other, i) => {
      this.states[i] = i === mine ? state : must(applyTransaction(other, { ops: (transaction as Transaction).ops, actor: who, addToHistory: false }, { time: this.time, origin: "remote" })).state;
    });
  }
}

describe.each(ways)("undoing a suggested change that copied text (%s, %s)", (...way) => {
  const pasted = () => {
    const session = new Session(way, boldList());
    session.run(ann, "suggests", "insertContent", { blocks: listAndCode }, [0, 1]);
    expect(session.shown).toBe("list(item(0[123]) item(A) item(code(B123)) item(4567))");
    return session;
  };

  it("leaves what is left of the copy when someone deleted the struck text and part of the copy", () => {
    const session = pasted();
    session.run(ben, "does", "deleteBackward", undefined, [0, 1], [2, 3]);
    expect(session.shown).toBe("list(item(03) item(4567))");
    session.replay(ann, "undo");
    expect(session.shown).toBe("list(item(03) item(4567))");
  });

  it("leaves the rest of the line in the pasted code once the paste was accepted", () => {
    const session = pasted();
    session.resolve(ben, "acceptSuggestions");
    expect(session.shown).toBe("list(item(0) item(A) item(code(B123)) item(4567))");
    expect(session.replay(ann, "undo")).toBe("done");
    expect(session.shown).toBe("list(item(0) item(code(123)) item(4567))");
  });

  it("leaves only the part of the copy whose original is gone", () => {
    const session = pasted();
    session.run(ben, "does", "deleteBackward", undefined, [0, 2], [0, 3]);
    expect(session.shown).toBe("list(item(0[13]) item(A) item(code(B123)) item(4567))");
    session.replay(ann, "undo");
    expect(session.shown).toBe("list(item(013) item(code(2)) item(4567))");
  });

  it("takes the whole paste back while the struck text is there, or is there again", () => {
    const session = pasted();
    session.run(ben, "does", "insertText", { text: "x" }, [0, 0]);
    session.resolve(ben, "acceptSuggestions");
    session.replay(ben, "undo");
    expect(session.replay(ann, "undo")).toBe("done");
    expect(session.shown).toBe("list(item(x0123) item(4567))");
  });

  it("leaves the copy of a paste that was undone and redone before it was accepted", () => {
    const session = pasted();
    session.replay(ann, "undo");
    session.replay(ann, "redo");
    session.resolve(ben, "acceptSuggestions");
    session.replay(ann, "undo");
    expect(session.shown).toBe("list(item(0) item(code(123)) item(4567))");
  });

  it.each<readonly [string, boolean, Place, Place, string]>([
    ["from the start of a line", false, [0, 0], [2, 0], "89 x0123 4567 y"],
    ["from the middle of a line to the middle of another", false, [0, 2], [2, 1], "019 x23 4567 8y"],
    ["in a list", true, [0, 0], [2, 0], "list(item(89) item(x) item(0123) item(4567) item(_) item(y))"],
  ])("leaves whole dragged lines after the drag was undone, redone and accepted: %s", (_, inList, from, to, accepted) => {
    for (const rounds of [1, 2]) {
      for (const isTypedBetween of [false, true]) {
        const lines = [line("a", "0123"), line("b", "4567"), line("c", "89"), line("d", "xy")];
        const session = new Session(way, ...(inList ? [list("list", ...lines)] : lines), line("e", "z"));
        session.run(ann, "suggests", "moveContent", { anchor: session.at(from), head: session.at(to), to: session.at([3, 1]) });
        for (let round = 0; round < rounds; round++) {
          expect(session.replay(ann, "undo")).toBe("done");
          if (isTypedBetween) session.run(ben, "does", "insertText", { text: "t" }, [4, 0]);
          expect(session.replay(ann, "redo")).toBe("done");
        }
        session.resolve(ben, "acceptSuggestions");
        const last = `${isTypedBetween ? "t".repeat(rounds) : ""}z`;
        expect(session.shown).toBe(`${accepted} ${last}`);
        session.replay(ann, "undo");
        // An empty item it added goes again.
        expect(session.shown, `${rounds} rounds, typed between: ${isTypedBetween}`).toBe(`${accepted.replace(" item(_)", "")} ${last}`);
      }
    }
  });

  it("leaves dragged text after the drag was undone and redone in a line that someone split since", () => {
    const session = new Session(way, line("a", "0123"), line("b", "45"));
    session.run(ann, "suggests", "moveContent", { anchor: session.at([0, 2]), head: session.at([0, 3]), to: session.at([0, 1]) });
    expect(session.shown).toBe("021[2]3 45");
    session.run(ben, "does", "splitBlock", undefined, [0, 0]);
    session.replay(ann, "undo");
    session.replay(ann, "redo");
    session.resolve(ben, "acceptSuggestions");
    expect(session.shown).toBe("_ 0213 45");
    session.replay(ann, "undo");
    expect(session.shown).toBe("_ 0213 45");
  });

  it.each<readonly [string, readonly [Place, Place, Place], (session: Session) => unknown, string]>([
    ["typed in the middle of it", [[0, 0], [0, 4], [1, 0]], (session) => session.run(ben, "does", "insertText", { text: "x" }, [1, 2]), "01x23"],
    ["split the line it was dragged to", [[0, 0], [0, 4], [1, 0]], (session) => session.run(ben, "does", "splitBlock", undefined, [1, 2]), "01 23"],
    ["deleted part of what it was dragged from", [[0, 0], [0, 2], [1, 0]], (session) => session.run(ben, "does", "deleteBackward", undefined, [0, 0], [0, 1]), "014567"],
    ["joined a line it was dragged from to another", [[2, 0], [0, 1], [0, 0]], (session) => session.run(ben, "does", "deleteBackward", undefined, [2, 0], [3, 0]), "123 4567"],
    ["joined two of the lines it became", [[1, 0], [2, 1], [0, 0]], (session) => session.run(ben, "does", "deleteBackward", undefined, [0, 4], [1, 0]), "45678"],
    ["pasted above the line it was dragged from", [[1, 0], [0, 1], [0, 0]], (session) => session.run(ben, "suggests", "insertContent", { blocks: listAndCode }, [0, 0]), "123"],
  ])("leaves dragged text after someone %s, and the drag was undone, redone and accepted", (_, [anchor, head, to], change, kept) => {
    const session = new Session(way, line("a", "0123"), line("b", "4567"), line("c", "89"));
    session.run(ann, "suggests", "moveContent", { anchor: session.at(anchor), head: session.at(head), to: session.at(to) });
    expect(change(session)).toBe(true);
    session.replay(ann, "undo");
    session.replay(ann, "redo");
    session.resolve(ben, "acceptSuggestions");
    const before = session.shown;
    session.replay(ann, "undo");
    for (const letter of kept.replace(/[^0-9]/g, "")) if (before.includes(letter)) expect(session.shown, before).toContain(letter);
  });

  it("leaves the right letter after someone split the line the drag struck and deleted a part of it", () => {
    const session = new Session(way, line("a", "0123"), line("b", "4567"), line("c", "89"), line("d", "xy"));
    session.run(ann, "suggests", "moveContent", { anchor: session.at([0, 1]), head: session.at([0, 3]), to: session.at([3, 1]) });
    session.run(ben, "does", "splitBlock", undefined, [0, 2]);
    session.replay(ann, "undo");
    session.replay(ann, "redo");
    expect(session.shown).toBe("0[1] [2]3 4567 89 x12y");
    session.run(ben, "does", "deleteBackward", undefined, [0, 1], [0, 2]);
    session.replay(ann, "undo");
    expect(session.shown).toBe("0 23 4567 89 x1y");
  });

  it("leaves the letters of a dragged list item that were deleted where it was dragged from", () => {
    const session = new Session(way, list("list", line("a", "0123"), line("b", "4567"), line("c", "89")));
    session.run(ann, "suggests", "moveContent", { anchor: session.at([1, 0]), head: session.at([2, 0]), to: session.at([0, 0]) });
    const lines = [...textBlocks(session.state().doc)];
    const struck = lines.findIndex(({ id }) => id === "b");
    session.run(ben, "does", "deleteBackward", undefined, [struck, 0], [struck, 1]);
    session.replay(ann, "undo");
    expect([...session.shown.replace(/[^0-9]/g, "")].sort().join("")).toBe("0123456789");
  });

  it("leaves dragged text where it went once the drag was accepted", () => {
    const session = new Session(way, line("a", "0123"), line("b", "4567"), line("c", "89"));
    session.run(ann, "suggests", "moveContent", { anchor: session.at([0, 1]), head: session.at([1, 2]), to: session.at([2, 1]) });
    expect(session.shown).toBe("0[123] [45]67 8123 459");
    session.resolve(ben, "acceptSuggestions");
    expect(session.shown).toBe("067 8123 459");
    session.replay(ann, "undo");
    expect(session.shown.replace(/[^0-9]/g, "")).toBe("0678123459");
  });

  it("leaves whole dragged lines where they went once the drag was accepted", () => {
    const session = new Session(way, line("a", "01"), line("b", "23"), line("c", "45"), line("d", "67"));
    session.run(ann, "suggests", "moveContent", { anchor: session.at([0, 1]), head: session.at([2, 1]), to: session.at([3, 1]) });
    session.resolve(ben, "acceptSuggestions");
    session.replay(ann, "undo");
    expect([...session.shown.replace(/[^0-9]/g, "")].sort().join("")).toBe("01234567");
  });

  it("leaves the copy of a drag that was redone long after it was undone", () => {
    const session = new Session(way, line("a", "0123"), line("b", "4567"), line("c", "x"));
    session.run(ann, "suggests", "moveContent", { anchor: session.at([0, 1]), head: session.at([0, 3]), to: session.at([1, 2]) });
    session.replay(ann, "undo");
    // Enough for the history to let go of what came before the undo.
    for (let i = 0; i < 1_200; i++) session.run(ben, "does", i % 2 ? "deleteBackward" : "insertText", i % 2 ? undefined : { text: "y" }, [2, i % 2 ? 1 : 0]);
    session.replay(ann, "redo");
    session.resolve(ben, "acceptSuggestions");
    session.replay(ann, "undo");
    expect(session.shown).toBe("03 451267 x");
  });

  it("leaves lines that came back with an undone reject, after the rest of the drag was accepted", () => {
    const session = new Session(way, line("a", "0123"), line("b", "4567"));
    session.run(ben, "suggests", "moveContent", { anchor: session.at([0, 0]), head: session.at([1, 0]), to: session.at([1, 2]) });
    expect(session.shown).toBe("[0123] 450123 67");
    const copy = findSuggestions(session.state().doc).find(({ insertions }) => insertions.length > 0)!.id;
    session.run(ben, "does", "rejectSuggestions", { suggestions: [copy] });
    session.resolve(ann, "acceptSuggestions");
    expect(session.shown).toBe("45 67");
    session.replay(ben, "undo");
    expect(session.shown).toBe("450123 67");
    session.replay(ben, "undo");
    expect(session.shown).toBe("45012367");
  });

  it("leaves someone's own new text where they dragged it once the line it came from is gone", () => {
    const session = new Session(way, line("a", "01"), line("b", "2"), line("c", "34"));
    session.run(ben, "suggests", "deleteBackward", undefined, [1, 0], [1, 1]);
    session.run(ann, "suggests", "insertText", { text: "A" }, [1, 0]);
    session.run(ann, "suggests", "insertText", { text: "B" }, [1, 2]);
    expect(session.shown).toBe("01 A[2]B 34");
    session.run(ann, "suggests", "moveContent", { anchor: session.at([1, 0]), head: session.at([1, 3]), to: session.at([2, 1]) });
    expect(session.shown).toBe("01 [2] 3AB4");
    session.run(ben, "does", "deleteBackward", undefined, [0, 2], [2, 0]);
    expect(session.shown).toBe("013AB4");
    expect(session.replay(ann, "undo")).toBe("refused");
    expect(session.shown).toBe("013AB4");
  });

  it("takes back a word typed over another with the same letters", () => {
    const session = new Session(way, line("a", "a cat"));
    session.run(ann, "suggests", "insertText", { text: "cats" }, [0, 2], [0, 5]);
    session.resolve(ben, "acceptSuggestions");
    expect(session.shown).toBe("a cats");
    session.replay(ann, "undo");
    expect(session.shown).toBe("a ");
  });
});

const blocksWithoutText: Readonly<Record<string, Omit<Block, "id">>> = {
  "a picture": { type: "image", attrs: { src: "https://example.com/a.png" } },
  "a rule": { type: "horizontal_rule" },
  "an equation": { type: "math_block", attrs: { tex: "x^2" } },
  "a file": { type: "file_download", attrs: { src: "https://example.com/a.zip", name: "a.zip" } },
  "a video": { type: "video_player", attrs: { src: "https://example.com/a.mp4" } },
  "a table of contents": { type: "table_of_contents" },
  "a picture in a quote": { type: "blockquote", children: [{ id: "inner", type: "image", attrs: { src: "https://example.com/a.png" } }] },
};
const blockCases = ways.flatMap((way) => Object.keys(blocksWithoutText).map((name) => [name, ...way] as const));

describe.each(blockCases)("undoing a suggested drag of %s (%s, %s)", (name, ...way) => {
  const { type } = blocksWithoutText[name]!;
  /** How many there are, not counting one struck for removal. */
  const count = (session: Session) => {
    const typesIn = (blocks: readonly Block[]): string[] => blocks.flatMap((block) => (block.suggestion?.kind === "remove" ? [] : [block.type, ...typesIn(block.children ?? [])]));
    return typesIn(session.state().doc.blocks).filter((one) => one === type).length;
  };
  const dragged = () => {
    const session = new Session(way, line("a", "0123"), { id: "p", ...blocksWithoutText[name]! }, line("b", "4567"), line("c", "89"));
    session.run(ann, "suggests", "moveContent", { anchor: session.at([0, 0]), head: session.at([1, 4]), to: session.at([2, 1]) });
    expect(count(session)).toBe(1);
    return session;
  };

  it("leaves it where it went once the drag was accepted", () => {
    const session = dragged();
    session.resolve(ben, "acceptSuggestions");
    const before = session.shown;
    session.replay(ann, "undo");
    expect(count(session)).toBe(1);
    expect(session.shown.replace(/[^0-9P]/g, "")).toBe(before.replace(/[^0-9P]/g, ""));
  });

  it("leaves it once the drag was undone, made again and accepted", () => {
    const session = dragged();
    session.replay(ann, "undo");
    session.replay(ann, "redo");
    session.resolve(ben, "acceptSuggestions");
    session.replay(ann, "undo");
    expect(count(session)).toBe(1);
  });

  it("takes the copy out while the original is there, or is there again", () => {
    const session = dragged();
    session.resolve(ben, "acceptSuggestions");
    session.replay(ben, "undo");
    expect(session.replay(ann, "undo")).toBe("done");
    expect(count(session)).toBe(1);
    expect(session.state().doc.blocks.map(({ id }) => id)).toEqual(["a", "p", "b", "c"]);
    expect(session.state().doc.blocks[1]!.suggestion).toBeUndefined();
  });
});

describe.each(ways)("undoing a suggested drag of the actor's own new blocks, or of several (%s, %s)", (...way) => {
  const picture = (id: string): Block => ({ id, type: "image", attrs: { src: `https://example.com/${id}.png` } });
  const quote = (id: string, ...children: Block[]): Block => ({ id, type: "blockquote", children });

  it.each(["typed", "accepted"] as const)("takes the copy out when the undo itself puts the original back (%s)", (since) => {
    const session = new Session(way, line("a", "0123"), line("c", "89"));
    session.run(ann, "suggests", "insertContent", { blocks: [quote("q", line("x", "AB"), picture("p"), line("y", "CD"), line("z", "EF"))] }, [0, 4]);
    session.run(ann, "suggests", "moveContent", { anchor: session.at([1, 1]), head: session.at([2, 1]), to: session.at([4, 1]) });
    if (since === "typed") session.run(ben, "does", "insertText", { text: "!" }, [2, 0]);
    else session.resolve(ben, "acceptSuggestions");
    expect(session.replay(ann, "undo")).toBe("done");
    expect(session.shown.match(/P/g)).toHaveLength(1);
  });

  it("takes the second copy out when a dragged quote's picture was dragged on", () => {
    const session = new Session(way, line("a", "one"), quote("q", line("b", "two"), picture("p"), line("c", "three")), line("d", "four"));
    session.run(ann, "suggests", "moveContent", { anchor: session.at([0, 3]), head: session.at([2, 4]), to: session.at([3, 4]) });
    const before = session.shown;
    const copy = [...textBlocks(session.state().doc)].findLastIndex(({ content }) => contentText(content!) === "two");
    expect(copy).toBeGreaterThan(1);
    session.run(ann, "suggests", "moveContent", { anchor: session.at([copy, 1]), head: session.at([copy + 1, 1]), to: session.at([3, 1]) });
    session.run(ben, "does", "insertText", { text: "x" }, [3, 0]);
    session.replay(ann, "undo");
    expect(session.shown.match(/P/g)).toHaveLength(before.match(/P/g)!.length);
  });

  it("leaves only the picture whose original is gone, of two in one quote", () => {
    const session = new Session(way, line("a", "01"), quote("q", line("b", "23"), picture("p1"), line("c", "45"), picture("p2"), line("d", "67")), line("e", "89"));
    session.run(ann, "suggests", "moveContent", { anchor: session.at([0, 1]), head: session.at([3, 2]), to: session.at([4, 1]) });
    session.apply(ben, [{ type: "remove_block", blockId: "p2" }]);
    session.replay(ann, "undo");
    const pictures = (blocks: readonly Block[]): unknown[] => blocks.flatMap((block) => (block.type === "image" ? [block.attrs!.src] : pictures(block.children ?? [])));
    expect(pictures(session.state().doc.blocks)).toEqual(["https://example.com/p1.png", "https://example.com/p2.png"]);
    expect([...textBlocks(session.state().doc)].map(({ content }) => contentText(content!))).toEqual(["01", "23", "45", "67", "8", "9"]);
  });
});

const fraction = fc.nat(99).map((n) => n / 100);
const stepArb = fc.record({
  who: fc.constantFrom(ann, ben),
  kind: fc.constantFrom("paste", "drag", "delete", "delete", "type", "accept", "accept", "reject", "undo", "undo", "undo", "redo"),
  which: fc.nat(99),
  from: fc.tuple(fraction, fraction),
  to: fc.tuple(fraction, fraction),
  caret: fc.tuple(fraction, fraction),
});
type Step = typeof stepArb extends fc.Arbitrary<infer T> ? T : never;
/** Anything in any order, or a suggestion that is taken back and made again, accepted by the other person and undone, with a few other steps between. */
const stepsArb = fc.oneof(
  fc.array(stepArb, { minLength: 3, maxLength: 9 }),
  fc.tuple(stepArb, fc.constantFrom("paste" as const, "drag" as const), fc.array(fc.tuple(stepArb, fc.constantFrom("paste" as const, "type" as const, "delete" as const)).map(([step, kind]): Step => ({ ...step, kind })), { maxLength: 1 }), fc.array(stepArb, { maxLength: 1 })).map(([step, suggested, before, after]): Step[] => {
    const other = step.who === ann ? ben : ann;
    return [{ ...step, kind: suggested }, ...before, { ...step, kind: "undo" }, { ...step, kind: "redo" }, ...after, { ...step, who: other, kind: "accept" }, { ...step, kind: "undo" }];
  }),
);
const pastes: readonly (readonly Block[])[] = [listAndCode, [line("x", "A"), code("c", "B")], [code("c", "B")], [line("x", "A"), line("y", "B")], [line("x", "A"), { id: "r", type: "horizontal_rule" }]];

it("never takes the last of the original text away with an undo, whatever two people suggest, accept, reject and take back", () => {
  fc.assert(
    fc.property(fc.constantFrom(...ways), fc.boolean(), fc.boolean(), stepsArb, (way, inList, isBold, steps) => {
      const lines = [line("a", "0123", isBold), line("b", "4567"), line("c", "89")];
      const picture: Block = { id: "p", type: "image", attrs: { src: "https://example.com/a.png" } };
      const session = new Session(way, ...(inList ? [list("list", ...lines)] : [lines[0]!, picture, ...lines.slice(1)]));
      const place = ([index, offset]: readonly [number, number]): Place => {
        const all = [...textBlocks(session.state().doc)];
        const at = Math.floor(index * all.length);
        return [at, Math.floor(offset * (contentLength(all[at]!.content!) + 1))];
      };
      // A redo can bring back text someone deleted since. Undoing that redo may take it again.
      const broughtBack = new Set<string>();
      for (const { who, kind, which, from, to, caret } of steps) {
        if (kind === "paste") session.run(who, "suggests", "insertContent", { blocks: pastes[which % pastes.length] }, place(from));
        else if (kind === "drag") session.run(who, "suggests", "moveContent", { anchor: session.at(place(from)), head: session.at(place(to)), to: session.at(place(caret)) });
        else if (kind === "delete") session.run(who, "does", "deleteBackward", undefined, place(from), place(to));
        else if (kind === "type") session.run(who, "does", "insertText", { text: "x" }, place(from));
        else if (kind === "accept" || kind === "reject") session.resolve(who, `${kind}Suggestions`, which % 2 ? which : undefined);
        else {
          const before = session.shown;
          session.replay(who, kind);
          const after = session.shown;
          if (kind === "redo") for (const letter of after) if (!before.includes(letter)) broughtBack.add(letter);
          if (kind === "undo") for (const letter of before.replace(/[^0-9P]/g, "")) if (!broughtBack.has(letter)) expect(after, `${before} → ${after} (${way.join(", ")})`).toContain(letter);
        }
      }
    }),
    { numRuns: propertyRuns() },
  );
});

/** A line that a paste struck in `pieces`, with a copy of each in code: text others struck before is left between them. */
function struckInPieces(pieces: number): EditorState {
  const struck = { type: "deletion", attrs: { suggestion: "s", author: { kind: "user", id: "cem" } } };
  const content = Array.from({ length: 2 * pieces }, (_, i) => (i % 2 ? { text: "-", marks: [struck] } : { text: "ab", marks: [{ type: "bold" }] }));
  const session = new Session(["auto", "one shared history"], { id: "a", type: "paragraph", content });
  expect(session.run(ann, "suggests", "insertContent", { blocks: [line("x", "A"), code("c", "B")] })).toBe(true);
  return session.state();
}

const lineTexts = (state: EditorState) => [...textBlocks(state.doc)].map((block) => contentText(block.content!));

it("undoes a paste that struck a line in thousands of pieces, after someone typed in it, in time", () => {
  const { state } = must(applyTransaction(struckInPieces(4_000), { ops: [{ type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "x" }] }], actor: ben }));
  const { ms, value } = timeFastest(() => replay(state, ann, "undo", {}));
  expect(lineTexts(must(value).state)).toEqual(["x" + "ab-".repeat(4_000)]);
  expect(ms).toBeLessThan(timeBudgetMs());
});

it("undoes and redoes a paste that struck a line in thousands of pieces, in time", () => {
  const undone = must(replay(struckInPieces(4_000), ann, "undo", {})).state;
  const { ms, value } = timeFastest(() => replay(must(replay(undone, ann, "redo", {})).state, ann, "undo", {}));
  expect(lineTexts(must(value).state)).toEqual(["ab-".repeat(4_000)]);
  expect(ms).toBeLessThan(timeBudgetMs());
});

it("undoes and redoes a drag over thousands of lines, in time, and still leaves its copy", () => {
  const lines = Array.from({ length: 2_000 }, (_, i) => line(`l${i}`, `<${i}>`));
  const session = new Session(["auto", "one shared history"], ...lines, line("end", "z"));
  expect(session.run(ann, "suggests", "moveContent", { anchor: { blockId: "l0", offset: 0 }, head: { blockId: "end", offset: 0 }, to: { blockId: "end", offset: 1 } })).toBe(true);
  const dragged = session.state();
  const { ms } = timeFastest(() => replay(must(replay(dragged, ann, "undo", {})).state, ann, "redo", {}));
  expect(ms).toBeLessThan(timeBudgetMs());
  session.replay(ann, "undo");
  session.replay(ann, "redo");
  session.resolve(ben, "acceptSuggestions");
  session.replay(ann, "undo");
  const text = lineTexts(session.state()).join("");
  for (let i = 0; i < lines.length; i++) expect(text).toContain(`<${i}>`);
});

it("leaves hundreds of letters that were deleted one by one where the paste copied them, in time", () => {
  // The pasted "A" comes first, so these are the letters "a".
  const ops = Array.from({ length: 200 }, (_, i): Operation => ({ type: "remove_inline", blockId: "a", offset: 3 * (199 - i) + 1, length: 1 }));
  const { state } = must(applyTransaction(struckInPieces(400), { ops, actor: ben }));
  const { ms, value } = timeFastest(() => replay(state, ann, "undo", {}));
  expect(lineTexts(must(value).state)).toEqual(["b-".repeat(200) + "ab-".repeat(200), "a".repeat(200)]);
  expect(ms).toBeLessThan(timeBudgetMs());
});

it("suggests dragging a line that is struck in thousands of places, in time", () => {
  const struck = { type: "deletion", attrs: { suggestion: "s", author: { kind: "user", id: "cem" } } };
  const content = Array.from({ length: 4_000 }, (_, i) => (i % 2 ? { text: "-", marks: [struck] } : { text: "ab" }));
  const state = createState({ doc: { blocks: [{ id: "a", type: "paragraph", content }, line("b", "01")] } });
  const drag = { anchor: { blockId: "a", offset: 0 }, head: { blockId: "a", offset: contentLength(content) }, to: { blockId: "b", offset: 1 } };
  const { ms, value } = timeFastest(() => runCommand(state, "moveContent", drag, ann, { suggesting: createSuggestionMode(ann, null) }));
  expect(lineTexts(must(value).state)).toEqual(["ab-".repeat(2_000), `0${"ab".repeat(2_000)}1`]);
  expect(ms).toBeLessThan(timeBudgetMs());
});
