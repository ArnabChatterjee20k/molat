// Controls the toolbar and the bubble menu share: mark toggles, the link button,
// and one tooltip per bar that names each control and shows its shortcut.
import type { EditorController } from "@molat/engine";
import { ariaKeyshortcuts, formatShortcut } from "@ui-sdk/web";
import { choose, containerChoices } from "./block-choices.ts";
import { commentedText } from "./comment-text.ts";
import { COMMENTS_CHANGE_EVENT, FIND_BAR_CHANGE_EVENT, findCommentPopover, findFindBar, findLinkPopover, LINK_POPOVER_CHANGE_EVENT } from "./editor-element.ts";
import { icons } from "./icons.ts";
import { lastInputWasKeyboard, markInstant } from "./input-modality.ts";
import { focusText, shownView, textHasFocus } from "./shown-views.ts";
import { canEdit, isReadOnly, runEdit } from "./read-only.ts";

export interface Hint {
  readonly label: string;
  readonly shortcut?: string;
}

/** Marks with a toggle, in toolbar order. */
export const markControls = [
  { type: "bold", label: "Bold", shortcut: "mod+b", icon: icons.bold },
  { type: "italic", label: "Italic", shortcut: "mod+i", icon: icons.italic },
  { type: "underline", label: "Underline", shortcut: "mod+u", icon: icons.underline },
  { type: "strike", label: "Strikethrough", shortcut: "mod+shift+x", icon: icons.strike },
  { type: "code", label: "Code", shortcut: "mod+e", icon: icons.code },
] as const;

export const linkHint: Hint = { label: "Link", shortcut: "mod+k" };

/** Bound by `<molat-editor>` (comment-shortcut.ts), like Mod+K. */
export const commentHint: Hint = { label: "Comment", shortcut: "mod+alt+m" };

/** The find keys, bound by `<molat-editor>` (find-shortcuts.ts) and in the find bar. */
export const findShortcuts = { find: "mod+f", replace: "mod+alt+f", next: "mod+g", previous: "mod+shift+g" } as const;

export const findHint: Hint = { label: "Find", shortcut: findShortcuts.find };

/** The `aria-keyshortcuts` attribute for a hint's shortcut ("Control+B"), or nothing without one. */
export function keyshortcutsAttribute(hint: Hint): string {
  return hint.shortcut ? ` aria-keyshortcuts="${escapeHtml(ariaKeyshortcuts(hint.shortcut))}"` : "";
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** Wraps a control so the bar's shared tooltip names it. */
export function withTooltip(tooltipId: string, hintKey: string, control: string): string {
  return `<ui-tooltip-trigger for="${tooltipId}" payload="${hintKey}">${control}</ui-tooltip-trigger>`;
}

export function tooltipHtml(tooltipId: string): string {
  return `<ui-tooltip id="${tooltipId}" class="molat-tooltip"><ui-tooltip-content side-offset="6" data-tooltip-for="${tooltipId}"></ui-tooltip-content></ui-tooltip>`;
}

export function markTogglesHtml(tooltipId: string): string {
  return markControls
    .map((mark) =>
      withTooltip(
        tooltipId,
        mark.type,
        `<ui-toggle data-mark="${mark.type}"><button type="button" class="molat-button" aria-label="${mark.label}"${keyshortcutsAttribute(mark)}>${mark.icon}</button></ui-toggle>`,
      ),
    )
    .join("");
}

/** The Link button, hidden while there is no `<molat-link-popover>` for it to open (`syncLinkControl`). */
export function linkButtonHtml(tooltipId: string): string {
  return withTooltip(
    tooltipId,
    "link",
    `<ui-toolbar-button data-action="link"><button type="button" class="molat-button" aria-label="${linkHint.label}"${keyshortcutsAttribute(linkHint)}>${icons.link}</button></ui-toolbar-button>`,
  ).replace("<ui-tooltip-trigger", "<ui-tooltip-trigger data-link-control hidden");
}

/** The Find button, hidden while its editor has no `<molat-find-bar>` (`syncFindControl`). */
export function findButtonHtml(tooltipId: string): string {
  return withTooltip(
    tooltipId,
    "find",
    `<ui-toolbar-button data-action="find"><button type="button" class="molat-button" aria-label="${findHint.label}"${keyshortcutsAttribute(findHint)}>${icons.find}</button></ui-toolbar-button>`,
  ).replace("<ui-tooltip-trigger", "<ui-tooltip-trigger data-find-control hidden");
}

/**
 * The Comment button, with a separator before it. Both stay hidden until a `<molat-comment-popover>` with a store
 * is on the page (`syncCommentControl`): without comments set up there is nothing for the button to do.
 */
export function commentButtonHtml(tooltipId: string): string {
  return `<ui-toolbar-separator data-comment-control hidden></ui-toolbar-separator>${withTooltip(
    tooltipId,
    "comment",
    `<ui-toolbar-button data-action="comment"><button type="button" class="molat-button" aria-label="${commentHint.label}"${keyshortcutsAttribute(commentHint)}>${icons.comment}</button></ui-toolbar-button>`,
  ).replace("<ui-tooltip-trigger", "<ui-tooltip-trigger data-comment-control hidden")}`;
}

/** Shows the hovered control's name and shortcut in the bar's tooltip. */
export function connectTooltip(root: Element, tooltipId: string, hints: Readonly<Record<string, Hint>>): void {
  const tooltip = root.querySelector(`#${tooltipId}`);
  // The tooltip moves its content while it's open, so look it up each time.
  const content = () => (root.getRootNode() as ParentNode).querySelector(`[data-tooltip-for="${tooltipId}"]`);
  // A tooltip reached with Tab appears and leaves without animation. Hover and press
  // are the pointer's, even when the last key pressed was typing in the editor.
  const pointerReasons = new Set(["trigger-hover", "trigger-press", "outside-press"]);
  tooltip?.addEventListener("openchange", (event) => {
    const popup = content();
    const { reason } = (event as CustomEvent).detail;
    if (popup) markInstant(popup, !pointerReasons.has(reason) && lastInputWasKeyboard());
  });
  tooltip?.addEventListener("payloadchange", (event) => {
    const hint = hints[String((event as CustomEvent).detail.value)];
    const popup = content();
    if (!popup || !hint) return;
    popup.innerHTML = escapeHtml(hint.label) + (hint.shortcut ? ` <kbd>${escapeHtml(formatShortcut(hint.shortcut))}</kbd>` : "");
  });
}

export const markHints: Record<string, Hint> = Object.fromEntries(
  markControls.map((mark) => [mark.type, { label: mark.label, shortcut: mark.shortcut }]),
);

/**
 * Runs a control's command when it's pressed. Toggles stay controlled: their press
 * is canceled, and `syncMarkToggles` presses them once the editor reports the change.
 */
export function connectControls(
  root: Element,
  controller: () => EditorController | null,
  /** The element whose `link-popover` attribute names the popover the Link button opens. */
  host: Element = root,
): () => void {
  const events = new AbortController();
  const { signal } = events;

  // Words selected just before the press may not have reached the model yet: a busy page hears of the press first.
  // Read now, before the click, so the controls are also on or off for those words by then.
  root.addEventListener(
    "pointerdown",
    () => {
      const editor = controller();
      if (editor && textHasFocus(editor)) shownView(editor)?.readDOMSelection();
    },
    { capture: true, signal },
  );

  // Pressing a control with a pointer keeps focus, and so the selection, in the editor.
  root.addEventListener(
    "mousedown",
    (event) => {
      const target = event.target as Element;
      if (target.closest("ui-toggle, ui-toolbar-button") && !target.closest("ui-select")) event.preventDefault();
    },
    { signal },
  );

  root.addEventListener(
    "pressedchange",
    (event) => {
      const toggle = event.target as HTMLElement;
      const editor = controller();
      const container = containerChoices.find((choice) => choice.value === toggle.dataset.container);
      if (!editor || !(toggle.matches("ui-toggle[data-mark]") || (toggle.matches("ui-toggle[data-container]") && container))) return;
      event.preventDefault();
      const { source } = (event as CustomEvent).detail;
      // ui-sdk drops writes to `pressed` made while its change event is dispatching,
      // so the command (and the editor's update of the toggle) runs once it's done.
      queueMicrotask(() => {
        // A pointer press gives the text focus back first, so the change is announced from there.
        if (source !== "keyboard") focusText(editor);
        if (toggle.dataset.mark) runEdit(editor, "toggleMark", { type: toggle.dataset.mark });
        else choose(editor, container!);
      });
    },
    { capture: true, signal },
  );

  root.addEventListener(
    "click",
    (event) => {
      const button = (event.target as Element).closest("ui-toolbar-button[data-action]") as HTMLElement | null;
      const editor = controller();
      if (!button || !editor || button.hasAttribute("disabled")) return;
      const action = button.dataset.action;
      if (action === "link") {
        findLinkPopover(host)?.edit();
        return;
      }
      if (action === "find") {
        findFindBar(host, editor)?.open();
        return;
      }
      if (action === "comment") {
        findCommentPopover(host)?.start();
        return;
      }
      // A click with detail 0 came from Enter or Space: keep focus in the toolbar. A pointer click gives
      // the text focus back first, so an undo or redo is announced from there.
      if ((event as MouseEvent).detail !== 0) focusText(editor);
      if (action) runEdit(editor, action);
    },
    { signal },
  );

  // The Comment button appears when a comment popover gets a store, and goes when it loses it.
  const page = host.getRootNode();
  page.addEventListener(COMMENTS_CHANGE_EVENT, () => {
    const editor = controller();
    if (editor) syncCommentControl(root, editor, host);
  }, { signal });
  page.addEventListener(LINK_POPOVER_CHANGE_EVENT, () => {
    const editor = controller();
    if (editor) syncLinkControl(root, editor, host);
  }, { signal });
  page.addEventListener(FIND_BAR_CHANGE_EVENT, () => {
    const editor = controller();
    if (editor) syncFindControl(root, editor, host);
  }, { signal });

  return () => events.abort();
}

export function syncMarkToggles(root: Element, controller: EditorController, host: Element = root): void {
  for (const toggle of root.querySelectorAll<HTMLElement & { pressed: boolean; disabled: boolean }>("ui-toggle[data-mark]")) {
    const type = toggle.dataset.mark!;
    setIfChanged(toggle, "pressed", controller.isActive(type));
    setIfChanged(toggle, "disabled", !canEdit(controller, "toggleMark", { type }));
  }
  syncLinkControl(root, controller, host);
  syncCommentControl(root, controller, host);
  syncFindControl(root, controller, host);
}

/** Shows the Find button while its editor has a find bar, also in read-only text. */
function syncFindControl(root: Element, controller: EditorController, host: Element): void {
  const control = root.querySelector<HTMLElement>("[data-find-control]");
  if (control) setIfChanged(control, "hidden", findFindBar(host, controller) === null);
}

/** Shows the Link button while there is a link popover for it to open, and enables it where a link can go. */
function syncLinkControl(root: Element, controller: EditorController, host: Element): void {
  const isAvailable = findLinkPopover(host) !== null;
  for (const control of root.querySelectorAll<HTMLElement>("[data-link-control]")) setIfChanged(control, "hidden", !isAvailable);
  const link = root.querySelector<HTMLElement>('ui-toolbar-button[data-action="link"]');
  link?.toggleAttribute("data-active", controller.isActive("link"));
  link?.toggleAttribute("disabled", !canEditLink(controller));
}

/** Shows the Comment button while the page has a comment popover with a store, and enables it over text that can be commented on. */
export function syncCommentControl(root: Element, controller: EditorController, host: Element = root): void {
  const controls = root.querySelectorAll<HTMLElement>("[data-comment-control]");
  if (controls.length === 0) return;
  const isAvailable = findCommentPopover(host, controller, false)?.isAvailable === true;
  for (const control of controls) setIfChanged(control, "hidden", !isAvailable);
  const button = root.querySelector<HTMLElement>('ui-toolbar-button[data-action="comment"]');
  button?.toggleAttribute("disabled", !canComment(controller));
}

/** Whether a comment can go on the selection: it takes the comment's mark, and has text to quote. */
export function canComment(controller: EditorController): boolean {
  return canEdit(controller, "addComment", { thread: "new-thread" }) && commentedText(controller.doc, controller.selection) !== null;
}

/**
 * Whether the link popover has something to do: change the link at the selection, or add one to it.
 * A link mark needs an href, so the check asks with a placeholder one.
 */
export function canEditLink(controller: EditorController): boolean {
  return (controller.isActive("link") && !isReadOnly(controller)) || canEdit(controller, "setMark", { type: "link", attrs: { href: "https://example.com" } });
}

export function setIfChanged<T extends object, K extends keyof T>(target: T, key: K, value: T[K]): void {
  if (target[key] !== value) target[key] = value;
}
