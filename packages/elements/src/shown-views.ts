// The views each controller is shown in. A controller a host made itself (createEditor, bound to
// Yjs) can't measure or focus; the <molat-editor> showing it can, so menus ask through here.
import type { BlockId, EditorController, Rect, Selection, TextRange } from "@molat/engine";
import type { EditorView, ShownMatches } from "@molat/view";

interface Showing {
  /** Every view showing the controller, oldest first. */
  readonly views: EditorView[];
  /** The view whose text box had focus last, while it still shows the controller. */
  focused: EditorView | null;
  /** The view of the element that made the controller (its own editor), while it shows it. */
  owner: EditorView | null;
}

const showings = new WeakMap<EditorController, Showing>();
const stopListening = new WeakMap<EditorView, () => void>();

/**
 * Records that `view` shows `controller`, until `stopShowing`. `owns`: the view's element made the
 * controller, so it answers for it until the user focuses another element showing it.
 */
export function startShowing(controller: EditorController, view: EditorView, owns = false): void {
  let showing = showings.get(controller);
  if (!showing) {
    showing = { views: [], focused: null, owner: null };
    showings.set(controller, showing);
  }
  const record = showing;
  if (!record.views.includes(view)) record.views.push(view);
  if (owns) record.owner = view;
  stopListening.get(view)?.();
  const onFocus = () => {
    record.focused = view;
    tellReadOnlyChange(controller);
  };
  view.dom.addEventListener("focusin", onFocus);
  stopListening.set(view, () => view.dom.removeEventListener("focusin", onFocus));
  if (view.dom.contains(view.dom.ownerDocument.activeElement)) record.focused = view;
  tellReadOnlyChange(controller);
}

export function stopShowing(controller: EditorController, view: EditorView): void {
  stopListening.get(view)?.();
  stopListening.delete(view);
  const showing = showings.get(controller);
  if (!showing) return;
  const index = showing.views.indexOf(view);
  if (index >= 0) showing.views.splice(index, 1);
  if (showing.focused === view) showing.focused = null;
  if (showing.owner === view) showing.owner = null;
  if (showing.views.length === 0) showings.delete(controller);
  tellReadOnlyChange(controller);
}

/** Who to tell when a controller's text becomes read-only or editable, and what they were told last. */
const readOnlyWatches = new WeakMap<EditorController, { readonly listeners: Set<() => void>; isReadOnly: boolean }>();

/** Whether the view answering for a controller is read-only. False when none shows it. */
export function isReadOnly(controller: EditorController): boolean {
  return viewOf(controller)?.isReadOnly ?? false;
}

/** Calls `listener` whenever `isReadOnly(controller)` has changed, until the returned function is called. */
export function onReadOnlyChange(controller: EditorController, listener: () => void): () => void {
  let watch = readOnlyWatches.get(controller);
  if (!watch) readOnlyWatches.set(controller, (watch = { listeners: new Set(), isReadOnly: isReadOnly(controller) }));
  const { listeners } = watch;
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Tells the controls of a controller when its answer changed: another view answers for it, or its view was switched. */
export function tellReadOnlyChange(controller: EditorController): void {
  const watch = readOnlyWatches.get(controller);
  const now = isReadOnly(controller);
  if (!watch || watch.isReadOnly === now) return;
  watch.isReadOnly = now;
  for (const listener of [...watch.listeners]) listener();
}

/**
 * The view that answers for a controller shown in several elements: the one the user focused last,
 * else the element that made it, else the newest.
 */
function viewOf(controller: EditorController): EditorView | undefined {
  const showing = showings.get(controller);
  if (!showing) return undefined;
  return showing.focused ?? showing.owner ?? showing.views.at(-1);
}

/** Where a selection or block is on screen: measured by the view answering for the controller, else by the controller. */
export function screenRectOf(controller: EditorController, target: Selection | BlockId): Rect | null {
  const view = viewOf(controller);
  return view ? view.rectOf(target) : controller.rectOf(target);
}

/** Highlights search matches in every view showing the controller; null takes them away. */
export function showMatches(controller: EditorController, matches: ShownMatches | null): void {
  for (const view of showings.get(controller)?.views ?? []) view.showMatches(matches);
}

/** Scrolls to a stretch of text in the view answering for the controller. */
export function scrollToText(controller: EditorController, range: TextRange): void {
  viewOf(controller)?.scrollToText(range);
}

/** Gives the text box focus back: the view answering for the controller's, else whatever the controller does. */
export function focusText(controller: EditorController): void {
  const view = viewOf(controller);
  if (view) view.focus();
  else controller.focus();
}

/** The text box of the view answering for a controller, or null when none shows it. */
export function textBoxOf(controller: EditorController): HTMLElement | null {
  return viewOf(controller)?.dom ?? null;
}

/** Whether the text box answering for the controller has focus. True when nothing can tell (no view). */
export function textHasFocus(controller: EditorController): boolean {
  const view = viewOf(controller);
  if (!view) return true;
  const active = view.dom.ownerDocument.activeElement;
  return active !== null && view.dom.contains(active);
}

/** Whether `node` is inside the text box answering for the controller. */
export function isInText(controller: EditorController, node: Node | null): boolean {
  const view = viewOf(controller);
  return !!view && !!node && view.dom.contains(node);
}

/** The element a block is drawn as in the text box answering for the controller, or null when none is shown. */
export function blockElement(controller: EditorController, id: BlockId): HTMLElement | null {
  const view = viewOf(controller);
  if (!view) return null;
  // Compared by attribute rather than selected, so an id never needs escaping.
  for (const element of view.dom.querySelectorAll<HTMLElement>("[data-block-id]")) {
    if (element.getAttribute("data-block-id") === id) return element;
  }
  return null;
}
