// The document the demo opens with, and how a task is added to it.
import { createBlockId } from "@molat/engine";
import type { Block, BlockId, Doc, Editor, Operation, Result, Transaction } from "@molat/engine";

/** The same content as the static HTML in site/index.html, which it replaces. */
export const launchPlan: Doc = {
  blocks: [
    { id: "h1", type: "heading", attrs: { level: 1 }, content: [{ text: "Q3 launch plan" }] },
    { id: "p1", type: "paragraph", content: [{ text: "We ship the editor in three steps." }] },
    { id: "h2", type: "heading", attrs: { level: 2 }, content: [{ text: "Step 1: the core" }] },
    {
      id: "l1",
      type: "task_list",
      children: [{ id: "t1", type: "task_item", attrs: { checked: true }, children: [{ id: "p2", type: "paragraph", content: [{ text: "Typing, undo and paste work in Chrome" }] }] }],
    },
  ],
};

export interface NewTask {
  readonly text: string;
  readonly taskId: BlockId;
  readonly paragraphId: BlockId;
  /** Puts the editor's own caret at the end of the task's text. */
  readonly takesCaret?: boolean;
}

/** Adds a task to the end of the last task list, or in a new list when there is none, as `editor`'s actor. */
export function appendTask(editor: Editor, task: NewTask): Result<Transaction> {
  const item: Block = {
    id: task.taskId,
    type: "task_item",
    attrs: { checked: false },
    children: [{ id: task.paragraphId, type: "paragraph", content: task.text === "" ? [] : [{ text: task.text }] }],
  };
  const list = editor.doc.blocks.findLast((block) => block.type === "task_list");
  const op: Operation = list
    ? { type: "insert_block", parentId: list.id, index: list.children?.length ?? 0, block: item }
    : { type: "insert_block", parentId: null, index: editor.doc.blocks.length, block: { id: createBlockId(), type: "task_list", children: [item] } };
  const end = { blockId: task.paragraphId, offset: task.text.length };
  return editor.apply({ ops: [op], actor: editor.actor, ...(task.takesCaret ? { selectionAfter: { kind: "text", anchor: end, head: end } } : {}) });
}
