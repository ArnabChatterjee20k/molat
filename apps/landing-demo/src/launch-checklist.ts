// The document of the "anything can wait" piece, with what the agent already suggested in it.
import { createEditor } from "@molat/engine";
import type { Doc } from "@molat/engine";
import { agentActor } from "./opening-document.ts";

const paragraph = (id: string, text: string) => ({ id, type: "paragraph", content: [{ text }] });

/** Before the agent's suggestions. site/index.html holds the same text, which the editor replaces. */
export const launchChecklist: Doc = {
  blocks: [
    { id: "publish", type: "heading", attrs: { level: 3 }, content: [{ text: "Before we publish" }] },
    paragraph("announce", "Write the announcement. Ask two people outside the team to read it."),
    {
      id: "tasks",
      type: "bullet_list",
      children: [
        { id: "task-1", type: "list_item", children: [paragraph("task-1-text", "Record a short demo")] },
        { id: "task-2", type: "list_item", children: [paragraph("task-2-text", "Read the docs on a phone")] },
      ],
    },
    paragraph("owners", "Ana owns the text, Ben owns the demo."),
  ],
};

/** The checklist after the agent, in suggestion mode, moved the owners to the top. */
export function reviewedChecklist(): Doc {
  const agent = createEditor({ doc: launchChecklist, actor: agentActor });
  agent.command("setSuggesting", { on: true });
  agent.apply({ ops: [{ type: "move_block", blockId: "owners", parentId: null, index: 1 }], actor: agentActor });
  return agent.doc;
}
