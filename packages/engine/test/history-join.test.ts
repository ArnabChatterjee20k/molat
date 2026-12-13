import { describe, expect, it } from "vitest";
import { applyTransaction, createState, undo } from "../src/index.ts";
import type { Actor, Block, EditorState, Operation } from "../src/index.ts";

const ann: Actor = { kind: "user", id: "ann" };
const bob: Actor = { kind: "user", id: "bob" };

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const insert = (block: Block, index: number): Operation => ({ type: "insert_block", parentId: null, index, block });
const ids = (state: EditorState) => state.doc.blocks.map((block) => block.id);

function must<T>(result: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function apply(state: EditorState, actor: Actor, op: Operation, joinPreviousStep: boolean | undefined, time = 0): EditorState {
  return must(applyTransaction(state, { ops: [op], actor, ...(joinPreviousStep === undefined ? {} : { joinPreviousStep }) }, { time })).state;
}

describe("joinPreviousStep", () => {
  const start = () => createState({ doc: { blocks: [paragraph("a", "a")] } });

  it("makes transactions after the first part of one undo step", () => {
    let state = apply(start(), ann, insert(paragraph("b", "b"), 1), undefined);
    state = apply(state, ann, insert(paragraph("c", "c"), 2), true);
    state = apply(state, ann, insert(paragraph("d", "d"), 3), true);
    expect(ids(state)).toEqual(["a", "b", "c", "d"]);
    state = must(undo(state, ann, { time: 10 })).state;
    expect(ids(state)).toEqual(["a"]);
  });

  it("starts a new step without the flag", () => {
    let state = apply(start(), ann, insert(paragraph("b", "b"), 1), undefined);
    state = apply(state, ann, insert(paragraph("c", "c"), 2), undefined);
    state = must(undo(state, ann, { time: 10 })).state;
    expect(ids(state)).toEqual(["a", "b"]);
  });

  it("starts a new step when another actor's change was logged in between", () => {
    let state = apply(start(), ann, insert(paragraph("b", "b"), 1), undefined);
    state = apply(state, bob, insert(paragraph("x", "x"), 0), undefined);
    state = apply(state, ann, insert(paragraph("c", "c"), 3), true);
    state = must(undo(state, ann, { time: 10 })).state;
    expect(ids(state)).toEqual(["x", "a", "b"]);
  });

  it("starts the first step when there is none to join", () => {
    let state = apply(start(), ann, insert(paragraph("b", "b"), 1), true);
    state = must(undo(state, ann, { time: 10 })).state;
    expect(ids(state)).toEqual(["a"]);
  });
});
