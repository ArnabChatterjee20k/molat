import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { applyTransaction, createState, discardHistoryStep, runCommand, textBlocks } from "../src/index.ts";
import type { Actor, Block, EditorState, Operation, Result } from "../src/index.ts";
import { replay } from "../src/commands.ts";

// Undoing an Enter while others edit the same lines: it never takes their text along, and the
// text keeps its order. When the lines can't be joined that way, both stay (#741).

const [ann, bob, cy] = ["ann", "bob", "cy"].map((id): Actor => ({ kind: "user", id })) as [Actor, Actor, Actor];
const paths = ["auto", "mapped"] as const;

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const listOf = (...items: Block[]): Block => ({ id: "list", type: "bullet_list", children: items.map((item) => ({ id: `item-${item.id}`, type: "list_item", children: [item] })) });
const stateOf = (...blocks: Block[]) => createState({ doc: { blocks } });
const textOf = (block: Block) => block.content!.map((inline) => ("text" in inline ? inline.text : "")).join("");
const lines = (state: EditorState) => [...textBlocks(state.doc)].map(textOf);

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

let time = 0;
/** Applies ops as a step of their own. */
const edit = (state: EditorState, actor: Actor, ...ops: Operation[]) => must(applyTransaction(state, { ops, actor }, { time: (time += 5000) })).state;

const typeOn = (state: EditorState, actor: Actor, line: number, offset: number, text: string) =>
  edit(state, actor, { type: "insert_inline", blockId: [...textBlocks(state.doc)][line]!.id, offset, inlines: [{ text }] });

function pressEnter(state: EditorState, actor: Actor, line: number, offset: number): EditorState {
  const point = { blockId: [...textBlocks(state.doc)][line]!.id, offset };
  const placed = must(applyTransaction(state, { ops: [], actor, selectionAfter: { kind: "text", anchor: point, head: point } })).state;
  return must(runCommand(placed, "splitBlock", undefined, actor, { time: (time += 5000) })).state;
}

describe.each(paths)("undoing an Enter others edited around (%s)", (path) => {
  const undo = (state: EditorState, actor: Actor) => replay(state, actor, "undo", { time: (time += 5000) }, path);
  const redo = (state: EditorState, actor: Actor) => replay(state, actor, "redo", { time: (time += 5000) }, path);

  it("keeps what someone typed on the new line above, and the line", () => {
    let state = pressEnter(stateOf(paragraph("p", "hello")), ann, 0, 0);
    state = typeOn(state, bob, 0, 0, "bob");
    expect(lines(state)).toEqual(["bob", "hello"]);
    const undone = undo(state, ann);
    // Nothing of the step can go, so it no longer applies.
    expect(undone.ok ? lines(undone.value.state) : undone.error.code).toBe("undo_conflict");
  });

  it("removes the new line above once what was typed there is gone again", () => {
    let state = pressEnter(stateOf(paragraph("p", "hello")), ann, 0, 0);
    state = typeOn(state, bob, 0, 0, "bob");
    state = must(undo(state, bob)).state;
    expect(lines(must(undo(state, ann)).state)).toEqual(["hello"]);
  });

  it("joins the two halves it separated after someone else's Enter earlier in the line", () => {
    let state = pressEnter(stateOf(paragraph("p", "abcdefghij")), ann, 0, 7);
    state = pressEnter(state, bob, 0, 3);
    expect(lines(state)).toEqual(["abc", "defg", "hij"]);
    state = must(undo(state, ann)).state;
    expect(lines(state)).toEqual(["abc", "defghij"]);
    expect(lines(must(redo(state, ann)).state)).toEqual(["abc", "defg", "hij"]);
    expect(lines(must(undo(state, bob)).state)).toEqual(["abcdefghij"]);
  });

  it("joins the second half after what someone typed on a line opened between them", () => {
    let state = pressEnter(stateOf(paragraph("p", "abcd")), ann, 0, 2);
    state = pressEnter(state, bob, 0, 2);
    state = typeOn(state, bob, 1, 0, "bob");
    expect(lines(state)).toEqual(["ab", "bob", "cd"]);
    expect(lines(must(undo(state, ann)).state)).toEqual(["ab", "bobcd"]);
  });

  it("keeps a divider someone put in a list item, and doesn't join lines across one", () => {
    const divider: Block = { id: "rule", type: "horizontal_rule" };
    let state = edit(stateOf(paragraph("p", "hello")), ann, { type: "insert_block", parentId: null, index: 1, block: listOf(paragraph("one", "1")) });
    state = edit(state, bob, { type: "insert_block", parentId: "item-one", index: 1, block: divider });
    state = must(undo(state, ann)).state;
    expect(JSON.stringify(state.doc)).toContain("horizontal_rule");
    expect(lines(state)).toEqual(["hello", ""]);

    state = pressEnter(stateOf(paragraph("p", "abcd")), ann, 0, 2);
    state = edit(state, bob, { type: "insert_block", parentId: null, index: 1, block: divider });
    const undone = undo(state, ann);
    expect(undone.ok ? lines(undone.value.state) : undone.error.code).toBe("undo_conflict");
  });

  it("undoes an insertion with very many children someone typed in", () => {
    const items = Array.from({ length: 130_000 }, (_, i) => ({ id: `item${i}`, type: "list_item", children: [paragraph(`line${i}`, "")] }));
    let state = edit(stateOf(paragraph("p", "hello")), ann, { type: "insert_block", parentId: null, index: 1, block: { id: "list", type: "bullet_list", children: items } });
    state = edit(state, bob, { type: "insert_inline", blockId: "line7", offset: 0, inlines: [{ text: "bob" }] });
    const undone = undo(state, ann);
    // Keeping the list or giving up are both fine. Failing in any other way, or taking the text, is not.
    if (undone.ok) expect(lines(undone.value.state)[8]).toBe("bob");
    else expect(undone.error.code).toBe("undo_conflict");
  }, 60_000);

  it("leaves both lines when a paragraph with text was put between them", () => {
    let state = pressEnter(stateOf(paragraph("p", "abcd")), ann, 0, 2);
    state = edit(state, bob, { type: "insert_block", parentId: null, index: 1, block: paragraph("new", "bob") });
    const undone = undo(state, ann);
    expect(undone.ok ? lines(undone.value.state) : undone.error.code).toBe("undo_conflict");
  });

  it("takes back only the pasted text from a paragraph someone typed in", () => {
    let state = edit(stateOf(paragraph("p", "hello")), ann, { type: "insert_block", parentId: null, index: 1, block: paragraph("new", "pasted") });
    state = typeOn(state, bob, 1, 3, "BOB");
    expect(lines(state)).toEqual(["hello", "pasBOBted"]);
    state = must(undo(state, ann)).state;
    expect(lines(state)).toEqual(["hello", "BOB"]);
    expect(lines(must(redo(state, ann)).state)).toEqual(["hello", "pasBOBted"]);
  });

  it("leaves a list item where it is when an item with text was put between", () => {
    let state = pressEnter(stateOf(listOf(paragraph("p", "abcd"))), ann, 0, 2);
    state = edit(state, bob, { type: "insert_block", parentId: "list", index: 1, block: { id: "new-item", type: "list_item", children: [paragraph("new", "bob")] } });
    const undone = undo(state, ann);
    expect(undone.ok ? lines(undone.value.state) : undone.error.code).toBe("undo_conflict");
  });

  it("keeps the order when someone added an item to the list an Enter split off", () => {
    let state = pressEnter(stateOf(listOf(paragraph("p", "ab"), paragraph("empty", ""), paragraph("q", "34"))), ann, 1, 0);
    // The empty item left the list, which is now one list above it and one below.
    expect(state.doc.blocks.map((block) => block.type)).toEqual(["bullet_list", "paragraph", "bullet_list"]);
    state = pressEnter(state, bob, 0, 1);
    state = must(undo(state, ann)).state;
    expect(lines(state)).toEqual(["a", "b", "", "34"]);
  });

  it("puts joined lines back in order below an added line someone typed on", () => {
    let state = edit(
      stateOf(paragraph("p", "abc"), paragraph("q", "def")),
      ann,
      { type: "remove_inline", blockId: "p", offset: 0, length: 3 },
      { type: "merge_block", blockId: "q", intoBlockId: "p" },
      { type: "insert_block", parentId: null, index: 0, block: paragraph("new", "") },
    );
    state = typeOn(state, bob, 0, 0, "bob");
    expect(lines(must(undo(state, ann)).state)).toEqual(["bob", "abc", "def"]);
  });

  it("keeps the lines around a pasted paragraph someone typed in", () => {
    const paste: Operation[] = [
      { type: "split_block", blockId: "p", offset: 2, newBlockId: "rest" },
      { type: "insert_block", parentId: null, index: 1, block: paragraph("new", "pasted") },
    ];
    let state = edit(stateOf(paragraph("p", "abcd")), ann, ...paste);
    state = typeOn(state, bob, 1, 6, "bob");
    expect(lines(must(undo(state, ann)).state)).toEqual(["ab", "bob", "cd"]);
  });

  it("undoes a large paste others typed a lot in, within the work limit", () => {
    let state = edit(stateOf(paragraph("p", "x")), ann, ...Array.from({ length: 300 }, (_, i): Operation => ({ type: "insert_block", parentId: null, index: i + 1, block: paragraph(`new${i}`, "pasted") })));
    state = edit(state, bob, ...Array.from({ length: 20_000 }, (_, i): Operation => ({ type: "insert_inline", blockId: `new${i % 150}`, offset: 3, inlines: [{ text: "b" }] })));
    expect(new Set(lines(must(replay(state, ann, "undo", { time: (time += 5000) })).state))).toEqual(new Set(["x", "b".repeat(133), "b".repeat(134)]));
  });

  it("keeps what someone typed in an item of an inserted list", () => {
    let state = edit(stateOf(paragraph("p", "hello")), ann, { type: "insert_block", parentId: null, index: 1, block: listOf(paragraph("one", "1"), paragraph("two", "2")) });
    state = typeOn(state, bob, 2, 1, "bob");
    expect(lines(must(undo(state, ann)).state)).toEqual(["hello", "", "bob"]);
  });

  it("keeps the text of a list item whose neighbour's Enter was undone first", () => {
    let state = pressEnter(stateOf(listOf(paragraph("p", "34"))), ann, 0, 1);
    // The text goes to a new item: what Enter did at the start of an item in versions before #850.
    const text = [...textBlocks(state.doc)][1]!.id;
    const list = state.doc.blocks[0]!;
    state = edit(
      state,
      bob,
      { type: "split_block", blockId: text, offset: 0, newBlockId: "rest" },
      { type: "insert_block", parentId: list.id, index: 2, block: { id: "rest-item", type: list.children![0]!.type, children: [] } },
      { type: "move_block", blockId: "rest", parentId: "rest-item", index: 0 },
    );
    expect(lines(state)).toEqual(["3", "", "4"]);
    state = must(undo(state, ann)).state;
    expect(lines(state)).toEqual(["3", "4"]);
    expect(lines(must(undo(state, bob)).state)).toEqual(["34"]);
  });

  it.each([["a list item", (block: Block): Block => listOf(block)], ["a paragraph", (block: Block): Block => block]] as const)("joins its halves again and leaves the empty line someone opened between them, in %s", (_name, holding) => {
    let state = pressEnter(stateOf(holding(paragraph("p", "34"))), ann, 0, 1);
    state = pressEnter(state, bob, 1, 0);
    expect(lines(state)).toEqual(["3", "", "4"]);
    state = must(undo(state, ann)).state;
    expect(lines(state)).toEqual(["34", ""]);
    expect(lines(must(undo(state, bob)).state)).toEqual(["34"]);
  });

  it("puts an item back in its list without the emptied one when that one's line was joined since", () => {
    let state = pressEnter(stateOf(listOf(paragraph("p", "12"), paragraph("q", "34"))), ann, 0, 2);
    // Enter in the empty item lifts it out of the list, which splits the list around it.
    state = pressEnter(state, bob, 1, 0);
    state = must(undo(state, ann)).state;
    state = must(undo(state, bob)).state;
    expect(lines(state)).toEqual(["12", "34"]);
    expect(state.doc.blocks.map((block) => block.children?.length)).toEqual([2]);
  });
});

/** Three people type, press Enter and undo, then each undoes everything. Returns the first thing that went wrong. */
function firstProblem(start: readonly Block[], seed: number, count: number, path: "auto" | "mapped"): string | null {
  let random = seed >>> 0 || 1;
  const upTo = (max: number) => {
    random ^= random << 13;
    random ^= random >>> 17;
    random ^= random << 5;
    return Math.floor(((random >>> 0) / 4294967296) * (max + 1));
  };
  let state = stateOf(...start);
  // Undoing an Enter must leave this as it is, and undoing typing takes out just that letter.
  let expected = lines(state).join("");
  let typed = 0;
  const people = [ann, bob, cy].map((actor) => ({ actor, steps: [] as string[] }));
  const undoOne = ({ actor, steps }: (typeof people)[number]): string | null => {
    const step = steps.pop()!;
    expected = expected.replace(step, "");
    const undone = replay(state, actor, "undo", { time: (time += 5000) }, path);
    if (!undone.ok) {
      if (undone.error.code !== "undo_conflict" || step !== "") return `undoing ${step || "Enter"}: ${undone.error.code}`;
      state = discardHistoryStep(state, actor, "undo");
      return null;
    }
    state = undone.value.state;
    const text = lines(state).join("");
    return text === expected ? null : `undoing ${step || "Enter"}: ${lines(state).join("/")} instead of ${expected}`;
  };
  for (let i = 0; i < count; i++) {
    const person = people[upTo(2)]!;
    const now = lines(state);
    const line = upTo(now.length - 1);
    const offset = upTo(now[line]!.length);
    const action = upTo(9);
    if (action < 4) {
      const letter = String.fromCodePoint(0x4e00 + typed++);
      const place = now.slice(0, line).join("").length + offset;
      expected = expected.slice(0, place) + letter + expected.slice(place);
      state = typeOn(state, person.actor, line, offset, letter);
      person.steps.push(letter);
    } else if (action < 8) {
      state = pressEnter(state, person.actor, line, offset);
      person.steps.push("");
    } else if (person.steps.length > 0) {
      const problem = undoOne(person);
      if (problem) return problem;
    }
  }
  while (people.some(({ steps }) => steps.length > 0)) {
    for (const person of people) {
      const problem = person.steps.length > 0 ? undoOne(person) : null;
      if (problem) return problem;
    }
  }
  return null;
}

describe("three people typing, pressing Enter and undoing (property)", () => {
  it.each(paths)("no one's text is lost or changes order (%s)", (path) => {
    fc.assert(
      fc.property(fc.integer(), fc.integer({ min: 1, max: 20 }), (seed, count) => {
        expect(firstProblem([paragraph("p", "012"), paragraph("q", "34")], seed, count, path)).toBeNull();
      }),
      { numRuns: propertyRuns() },
    );
  }, 60_000);

  it.each(paths)("no one's text is lost in a list (%s)", (path) => {
    fc.assert(
      fc.property(fc.integer(), fc.integer({ min: 1, max: 20 }), (seed, count) => {
        const problem = firstProblem([listOf(paragraph("p", "012"), paragraph("q", "34"))], seed, count, path);
        // Undoing an Enter that moved an empty item out of the list can put it back at another place.
        const [text, wanted] = (problem?.match(/: (.*) instead of (.*)$/) ?? ["", "", ""]).slice(1).map((letters) => [...letters.replaceAll("/", "")].sort().join(""));
        if (problem && (text === "" || text !== wanted)) expect(problem).toBeNull();
      }),
      { numRuns: propertyRuns() },
    );
  }, 60_000);
});
