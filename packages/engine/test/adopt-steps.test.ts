import { describe, expect, it } from "vitest";
import { contentText, createEditor, HISTORY_DEPTH, type Actor, type Editor } from "../src/index.ts";

const ann: Actor = { kind: "user", id: "ann" };
const agent: Actor = { kind: "agent", id: "writer", model: "test-model", runId: "run-1" };
const setup = (): Editor => {
  let time = 0;
  return createEditor({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "." }] }] }, actor: ann, now: () => (time += 5000) });
};
const type = (editor: Editor, text: string, actor: Actor) => void editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text }] }], actor });
const text = (editor: Editor) => contentText(editor.doc.blocks[0]!.content!);

describe("adoptSteps", () => {
  it("makes several steps of an agent one undo step of the editor's actor, and tells listeners", () => {
    const editor = setup();
    type(editor, "c", agent);
    type(editor, "b", ann);
    editor.run("undo");
    const since = editor.state.history.length;
    type(editor, "x", agent);
    type(editor, "y", agent);
    let couldUndo: boolean | undefined;
    editor.subscribe(({ docChanged }) => void (couldUndo = !docChanged && editor.can("undo")));
    expect(editor.can("undo")).toBe(false);
    expect(editor.adoptSteps(agent, since)).toBe(true);
    expect(couldUndo).toBe(true);
    // As after any new edit.
    expect(editor.can("redo")).toBe(false);
    editor.run("undo");
    expect(text(editor)).toBe("c.");
    expect(editor.can("undo")).toBe(false);
    editor.run("redo");
    expect(text(editor)).toBe("yxc.");
  });

  it("leaves out what was typed before the agent's first edit, and takes along what the agent took out itself", () => {
    const editor = setup();
    const since = editor.state.history.length;
    type(editor, "a", ann);
    type(editor, "x", agent);
    editor.apply({ ops: [{ type: "remove_inline", blockId: "p", offset: 0, length: 1 }], actor: agent, addToHistory: false });
    type(editor, "y", agent);
    expect(editor.adoptSteps(agent, since)).toBe(true);
    for (const [command, expected] of [["undo", "a."], ["undo", "."], ["redo", "a."], ["redo", "ya."]] as const) {
      editor.run(command);
      expect(text(editor)).toBe(expected);
    }
  });

  it("changes nothing when there is nothing to take, someone else edited, or it was the editor's own actor", () => {
    const editor = setup();
    expect(editor.adoptSteps(agent, 0)).toBe(false);
    type(editor, "x", agent);
    editor.applyRemote({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "r" }] }], actor: { kind: "user", id: "ben" } });
    type(editor, "y", agent);
    const { state } = editor;
    expect(editor.adoptSteps(agent, 0)).toBe(false);
    expect(editor.adoptSteps(ann, 0)).toBe(false);
    expect(editor.adoptSteps(agent, 100)).toBe(false);
    expect(editor.state).toBe(state);
  });

  it("refuses more steps than the history holds, unless they were joined", () => {
    for (const joinPreviousStep of [false, true]) {
      const editor = setup();
      for (let i = 0; i <= HISTORY_DEPTH; i++) editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "x" }] }], actor: agent, joinPreviousStep });
      expect(editor.adoptSteps(agent, 0)).toBe(joinPreviousStep);
    }
  });
});
