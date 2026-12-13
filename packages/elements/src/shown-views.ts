// The view each controller is shown in. A controller a host made itself (createEditor, bound to
// Yjs) can't measure or focus; the <molat-editor> showing it can, so menus ask through here.
import type { BlockId, EditorController, Rect, Selection } from "@molat/engine";
import type { EditorView } from "@molat/view";

/** The views showing each controller, oldest first: the newest one measures and focuses it. */
const views = new WeakMap<EditorController, EditorView[]>();

/** Records that `view` shows `controller`, until `stopShowing`. */
export function startShowing(controller: EditorController, view: EditorView): void {
  const shown = views.get(controller) ?? [];
  views.set(controller, [...shown.filter((other) => other !== view), view]);
}

export function stopShowing(controller: EditorController, view: EditorView): void {
  const shown = views.get(controller)?.filter((other) => other !== view) ?? [];
  if (shown.length > 0) views.set(controller, shown);
  else views.delete(controller);
}

const viewOf = (controller: EditorController): EditorView | undefined => views.get(controller)?.at(-1);

/** Where a selection or block is on screen: measured by the view showing the controller, else by the controller. */
export function screenRectOf(controller: EditorController, target: Selection | BlockId): Rect | null {
  const view = viewOf(controller);
  return view ? view.rectOf(target) : controller.rectOf(target);
}

/** Gives the text box focus back: the view showing the controller's, else whatever the controller does. */
export function focusText(controller: EditorController): void {
  const view = viewOf(controller);
  if (view) view.focus();
  else controller.focus();
}
