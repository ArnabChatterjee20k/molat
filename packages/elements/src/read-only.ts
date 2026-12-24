// What the toolbar and menus do through a controller, refused while the <molat-editor> answering for it is
// read-only. The controller itself stays open: commands the app runs on it are the app's to decide.
import { fail, type EditorController, type Result, type RunOptions } from "@molat/engine";
import { focusText, isReadOnly, shownView } from "./shown-views.ts";

export { isReadOnly } from "./shown-views.ts";

/** Whether a control may run this command now: the text isn't read-only, and the controller says it can. */
export function canEdit(controller: EditorController, command: string, args?: Readonly<Record<string, unknown>>): boolean {
  return !isReadOnly(controller) && controller.can(command, args);
}

/**
 * Runs a control's command, unless the text is read-only (it can become so while a menu or field is open). Why an undo or
 * redo did nothing shows beside the text, as after their keys; for other commands the control says it.
 */
export function runEdit(controller: EditorController, command: string, args?: Readonly<Record<string, unknown>>, options?: RunOptions): Result {
  if (isReadOnly(controller)) return fail("read_only", "The document is read-only here.");
  const result = controller.run(command, args, options);
  if (!result.ok && (command === "undo" || command === "redo")) shownView(controller)?.tellRefused({ command, error: result.error });
  return result;
}

/** Closes a popup that edits the text because the text became read-only. Focus that was in it goes to the text. */
export function closeForReading(controller: EditorController, popup: { open: boolean; api: { close(): unknown } }, content: Element): void {
  if (!popup.open) return;
  const hadFocus = content.contains(content.ownerDocument.activeElement);
  popup.api.close();
  if (hadFocus) focusText(controller);
}
