import { createEditor, type Actor, type Editor, type Operation } from "@molat/engine";
import { beforeEach, describe, expect, it } from "vitest";
import { AgentText } from "../src/agent-text.ts";

const ana: Actor = { kind: "user", id: "ana" };
const agent: Actor = { kind: "agent", id: "agent" };

describe("AgentText", () => {
  let editor: Editor;
  let agentText: AgentText;
  const apply = (actor: Actor, op: Operation) => {
    const result = editor.apply({ ops: [op], actor });
    if (!result.ok) throw new Error(result.error.message);
  };
  const type = (actor: Actor, offset: number, text: string) => apply(actor, { type: "insert_inline", blockId: "p1", offset, inlines: [{ text }] });

  beforeEach(() => {
    editor = createEditor({ actor: ana, doc: { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "abc" }] }, { id: "p2", type: "paragraph", content: [{ text: "xy" }] }] } });
    agentText = new AgentText();
    editor.subscribe((change) => agentText.follow(change));
  });

  it("holds what the agent inserted, moves it with edits before it and splits it around the visitor's", () => {
    type(agent, 3, "AGENT");
    expect(agentText.spansIn("p1")).toEqual([{ from: 3, to: 8 }]);
    type(ana, 0, "12");
    expect(agentText.spansIn("p1")).toEqual([{ from: 5, to: 10 }]);
    type(ana, 7, "me");
    expect(agentText.spansIn("p1")).toEqual([{ from: 5, to: 7 }, { from: 9, to: 12 }]);
    type(ana, 12, "end");
    expect(agentText.spansIn("p1")).toEqual([{ from: 5, to: 7 }, { from: 9, to: 12 }]);
  });

  it("follows deletion, splitting and joining", () => {
    type(agent, 3, "AGENT");
    apply(ana, { type: "remove_inline", blockId: "p1", offset: 2, length: 2 });
    expect(agentText.spansIn("p1")).toEqual([{ from: 2, to: 6 }]);
    apply(ana, { type: "split_block", blockId: "p1", offset: 4, newBlockId: "p3" });
    expect(agentText.spansIn("p1")).toEqual([{ from: 2, to: 4 }]);
    expect(agentText.spansIn("p3")).toEqual([{ from: 0, to: 2 }]);
    apply(ana, { type: "merge_block", blockId: "p2", intoBlockId: "p3" });
    expect(agentText.spansIn("p3")).toEqual([{ from: 0, to: 2 }]);
    apply(ana, { type: "merge_block", blockId: "p3", intoBlockId: "p1" });
    expect(agentText.spansIn("p1")).toEqual([{ from: 2, to: 6 }]);
  });

  it("knows the blocks the agent added, and still does after one is deleted and undone", () => {
    apply(agent, { type: "insert_block", parentId: null, index: 2, block: { id: "p4", type: "paragraph", content: [{ text: "mine" }] } });
    expect(agentText.hasInserted("p4")).toBe(true);
    apply(ana, { type: "remove_block", blockId: "p4" });
    expect(editor.command("undo").ok).toBe(true);
    expect(agentText.spansIn("p4")).toEqual([{ from: 0, to: 4 }]);
    expect(agentText.hasInserted("p1")).toBe(false);
  });
});
