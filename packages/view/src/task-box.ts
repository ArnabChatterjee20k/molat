// To-do items in the editor: their boxes can be ticked. Outside it (renderReadOnly, a copy) they are drawn as they are, disabled.
import type { Block, BlockId } from "@molat/engine";
import { defaultBlockRenderers, TASK_BOX_ATTR, type BlockRenderer } from "./render.ts";

/** What the boxes ask of the view they are in. */
export interface TaskBoxHost {
  readonly isReadOnly: boolean;
  /** Ticks or unticks an item. Returns whether it is ticked now. */
  toggleTask(blockId: BlockId): boolean;
}

/** Draws a to-do item with a box that a click ticks. */
export function taskItemRenderer(host: TaskBoxHost): BlockRenderer {
  return (block, document) => {
    const drawn = defaultBlockRenderers.task_item!(block, document);
    const box = drawn.dom.querySelector<HTMLInputElement>(`:scope > [${TASK_BOX_ATTR}]`)!;
    box.disabled = host.isReadOnly;
    // The keyboard has a shortcut for the caret's item, so Tab goes past the boxes.
    box.tabIndex = -1;
    box.setAttribute("aria-label", "Done");
    // A press leaves the focus and the caret where they are.
    box.addEventListener("mousedown", (event) => event.preventDefault());
    // The browser has ticked the box already; it ends up as the document says, also when the change was refused.
    box.addEventListener("click", () => (box.checked = host.toggleTask(block.id)));
    // They are about the box, not about the text around it.
    for (const type of ["input", "change"]) box.addEventListener(type, (event) => event.stopPropagation());
    const update = (shown: Block): boolean => {
      const isChecked = shown.attrs?.checked === true;
      box.checked = isChecked;
      drawn.dom.dataset.checked = String(isChecked);
      return true;
    };
    return { ...drawn, update };
  };
}

/** Lets the boxes drawn in `root` be ticked, or not. */
export function setTaskBoxesDisabled(root: Element, isDisabled: boolean): void {
  for (const box of root.querySelectorAll<HTMLInputElement>(`[${TASK_BOX_ATTR}]`)) box.disabled = isDisabled;
}
