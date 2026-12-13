import type { EditorController, Rect } from "@molat/engine";
import { screenRectOf } from "./shown-views.ts";

/**
 * Something a ui-sdk popup can sit beside: the editor's current selection.
 * Popups read it on every position check, so it follows the selection. While the
 * selection is off screen it keeps the last place it had.
 */
export function selectionAnchor(controller: () => EditorController | null): { getBoundingClientRect(): DOMRect } {
  let last: Rect = { x: 0, y: 0, width: 0, height: 0 };
  return {
    getBoundingClientRect() {
      const editor = controller();
      const rect = editor ? screenRectOf(editor, editor.selection) : null;
      if (rect) last = rect;
      return new DOMRect(last.x, last.y, last.width, last.height);
    },
  };
}
