import { contentText, findBlock, type Editor } from "@molat/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DemoSession } from "../src/demo-session.ts";

const textOf = (editor: Editor, id: string): string => contentText(findBlock(editor.doc, id)?.content ?? []);

describe("DemoSession", () => {
  let session: DemoSession;
  beforeEach(() => void (session = new DemoSession()));
  afterEach(() => session.destroy());
  /** Ticks until `isThere`, or fails. */
  const runUntil = (isThere: () => boolean): void => {
    for (let ticks = 0; !isThere(); ticks++) {
      if (ticks > 1000) throw new Error("The agent never got there.");
      session.runAgent(false);
    }
  };

  it("lets the agent write through its own editor, as its own actor", () => {
    const authors = new Set<string>();
    session.editor.subscribe((change) => authors.add(`${change.actor.kind}:${change.actor.id}`));
    runUntil(() => session.agentStatus === "done");
    expect([...authors]).toEqual(["agent:agent"]);
    expect(textOf(session.editor, "p1")).toBe("We ship the editor in three steps. Each step has an owner and a date.");
    expect(textOf(session.editor, "p4")).toBe("Agents edit blocks by id, with their own undo");
    expect(session.editor.doc).toEqual(session.agentEditor.doc);
    expect(session.editor.can("undo")).toBe(false);
    expect(session.agentEditor.can("undo")).toBe(true);
    expect(session.agentCaret).toBeNull();
  });

  it("does all of it at once with reduced motion", () => {
    session.runAgent(true);
    expect(session.agentStatus).toBe("done");
    expect(textOf(session.editor, "p3")).toBe("Two people can edit the same paragraph");
  });

  it("shares the agent's caret while it types, and the visitor can type in the same paragraph", () => {
    runUntil(() => textOf(session.editor, "p3") === "Two pe");
    expect(session.agentCaret).toEqual({ blockId: "p3", offset: 6 });
    session.editor.apply({ actor: session.editor.actor, ops: [{ type: "insert_inline", blockId: "p3", offset: 0, inlines: [{ text: ">> " }] }] });
    expect(session.agentCaret).toEqual({ blockId: "p3", offset: 9 });
    runUntil(() => session.agentStatus !== "typing");
    expect(textOf(session.editor, "p3")).toBe(">> Two people can edit the same paragraph");
    expect(session.agentText.spansIn("p3")).toEqual([{ from: 3, to: 41 }]);
    expect(session.editor.command("undo").ok).toBe(true);
    expect(textOf(session.editor, "p3")).toBe("Two people can edit the same paragraph");
  });

  it("keeps typing after its own words when the visitor presses Enter inside them", () => {
    runUntil(() => textOf(session.editor, "p3") === "Two people");
    session.editor.apply({ ops: [], actor: session.editor.actor, selectionAfter: { kind: "text", anchor: { blockId: "p3", offset: 4 }, head: { blockId: "p3", offset: 4 } } });
    expect(session.editor.command("splitBlock").ok).toBe(true);
    const { selection } = session.editor;
    const newBlock = selection.kind === "text" ? selection.head.blockId : "";
    expect(session.agentCaret).toEqual({ blockId: newBlock, offset: 6 });
    runUntil(() => session.agentStatus !== "typing");
    expect(textOf(session.editor, "p3")).toBe("Two ");
    expect(textOf(session.editor, newBlock)).toBe("people can edit the same paragraph");
  });

  it("skips a step whose place the visitor deleted, and writes nowhere else", () => {
    runUntil(() => textOf(session.editor, "p3") === "Two");
    session.editor.apply({ actor: session.editor.actor, ops: [{ type: "remove_block", blockId: "l1" }, { type: "remove_block", blockId: "p1" }] });
    runUntil(() => session.agentStatus === "done");
    expect(session.editor.doc.blocks.map((block) => block.type)).toEqual(["heading", "heading", "task_list"]);
    expect(textOf(session.editor, "h2")).toBe("Step 1: the core");
    expect(textOf(session.editor, "p4")).toBe("Agents edit blocks by id, with their own undo");
  });

  it("holds both sides' edits back while offline and merges them after", () => {
    runUntil(() => textOf(session.editor, "p3") === "Two");
    session.goOffline();
    expect(session.agentCaret).toBeNull();
    expect(session.hasWaitingEdits).toBe(false);
    session.addTask("Mine");
    session.toggleTask("t1");
    expect(session.hasWaitingEdits).toBe(true);
    runUntil(() => textOf(session.agentEditor, "p4").length === 5);
    expect(textOf(session.editor, "p3")).toBe("Two");
    expect(JSON.stringify(session.agentEditor.doc)).not.toContain("Mine");

    session.goOnline();
    expect(session.hasWaitingEdits).toBe(false);
    expect(session.log.lines.map(({ text }) => text)).toContain("online · your edits sent, the agent's received");
    expect(session.editor.doc).toEqual(session.agentEditor.doc);
    expect(JSON.stringify(session.agentEditor.doc)).toContain("Mine");
    expect(session.agentCaret).toEqual({ blockId: "p4", offset: 5 });
    runUntil(() => session.agentStatus === "done");
    expect(session.editor.doc).toEqual(session.agentEditor.doc);

    // The visitor's undo still takes back only the visitor's edits.
    while (session.editor.can("undo")) session.editor.command("undo");
    expect(JSON.stringify(session.editor.doc)).not.toContain("Mine");
    expect(textOf(session.editor, "p4")).toBe("Agents edit blocks by id, with their own undo");
  });

  it("adds a task in a new list when the visitor deleted the list", () => {
    session.editor.apply({ actor: session.editor.actor, ops: [{ type: "remove_block", blockId: "l1" }] });
    session.addTask("Again");
    expect(session.editor.doc.blocks.at(-1)?.type).toBe("task_list");
  });
});
