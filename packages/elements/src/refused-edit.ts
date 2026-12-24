// Says in plain words, beside the text, why an edit from a key, typing, a paste or a drop did nothing.
import { findBlock, type Actor, type Doc, type EditorChange, type EditorController, type MolatError } from "@molat/engine";
import type { EditorView, RefusedEdit } from "@molat/view";

/** What the person is told, by reason. The engine's own errors name block ids and commands, so their wording is never shown. */
const messages = {
  moved_text_place: "“Moved from here” only marks where text was, so other text can't join that line. Accept or reject the move first.",
  suggested_removal: "This is suggested for removal, so nothing can be added to it. Reject that suggestion first.",
  pending_suggestion: "This already has a suggested change. Accept or reject it first, or turn off “Suggest changes”.",
  not_suggestable: "“Suggest changes” can't do that here. Turn it off to make this change.",
  inside_suggestion: "That would mix this text into a suggestion. Accept or reject that suggestion first.",
  needs_outer_accept: "This is inside another suggestion. Accept that one first.",
  read_only_content: "This editor doesn't recognize this content, so it can't be edited here, only deleted as a whole.",
  undo_conflict: "That change can't be undone, because the text has changed since. Undo again to go one step further back.",
  redo_conflict: "That change can't be redone, because the text has changed since.",
  too_deep: "This can't be nested any deeper.",
  too_large: "That is too much at once. Try it in smaller parts.",
  not_loaded: "The chart panel couldn't be loaded. Check your connection and try again.",
  does_not_fit: "That can't go here. Try another place in the text.",
} as const;

export type RefusedEditCode = keyof typeof messages;

export interface RefusedEditDetail {
  /** The command that was refused, such as `deleteBackward` or `insertText`. */
  readonly command: string;
  readonly code: RefusedEditCode;
  /** Why, in words for the person typing. */
  readonly message: string;
}

/** Why a suggestion got in the way, read from the block the error names. */
function suggestionReason(error: MolatError, doc: Doc): RefusedEditCode {
  const blockId = error.details?.blockId;
  const suggestion = typeof blockId === "string" ? findBlock(doc, blockId)?.suggestion : undefined;
  if (!suggestion) return "not_suggestable";
  if (suggestion.kind !== "remove") return "pending_suggestion";
  return suggestion.moved === undefined ? "suggested_removal" : "moved_text_place";
}

/** The reason to give for a refused edit, or null when nothing needs saying: there was nothing to do, or the error is a fault in code. */
export function refusedEditCode({ command, error }: RefusedEdit, doc: Doc): RefusedEditCode | null {
  switch (error.code) {
    case "suggestion_unsupported":
      return suggestionReason(error, doc);
    case "command_not_applicable":
      // Only a refusal over someone's suggestion names one; the others mean the key has nothing to do here.
      if (error.details?.suggestion === undefined) return null;
      return command === "acceptSuggestion" ? "needs_outer_accept" : "inside_suggestion";
    case "schema_violation":
      return command === "undo" ? "undo_conflict" : command === "redo" ? "redo_conflict" : "does_not_fit";
    case "too_complex":
      return "too_large";
    case "read_only_content":
    case "undo_conflict":
    case "redo_conflict":
    case "too_deep":
    case "too_large":
    case "not_loaded":
      return error.code;
    default:
      return null;
  }
}

/** Space kept between the message and what it must not cover, in CSS pixels. */
const GAP = 8;

/** The part of the window `element` can be seen in, top and bottom: above an on-screen keyboard, and inside what scrolls or clips it. */
function visibleSpan(element: HTMLElement): { top: number; bottom: number } {
  const { body, defaultView: win } = element.ownerDocument;
  const viewport = win?.visualViewport;
  let top = viewport?.offsetTop ?? 0;
  let bottom = viewport ? top + viewport.height : Infinity;
  for (let parent = element.parentElement; win && parent && parent !== body; parent = parent.parentElement) {
    if (win.getComputedStyle(parent).overflowY === "visible") continue;
    const box = parent.getBoundingClientRect();
    top = Math.max(top, box.top);
    bottom = Math.min(bottom, box.bottom);
  }
  return { top, bottom };
}

/** Moves the message off the caret's line and off open popups (a suggestion's card), to the first free place: below one of them, else above. */
function keepInSight(message: HTMLElement, view: EditorView, controller: EditorController): void {
  const box = message.getBoundingClientRect();
  const visible = visibleSpan(message);
  const taken: { top: number; bottom: number }[] = [];
  const { selection } = controller;
  const caret = selection.kind === "text" ? view.rectOf({ kind: "text", anchor: selection.head, head: selection.head }) : null;
  if (caret) taken.push({ top: caret.y, bottom: caret.y + caret.height });
  for (const popup of message.ownerDocument.querySelectorAll("[popover]")) {
    const rect = popup.getBoundingClientRect();
    // A closed one has no size.
    if (rect.height > 0 && rect.left < box.right && rect.right > box.left) taken.push(rect);
  }
  const places = [Math.min(box.bottom, visible.bottom - GAP), ...taken.map((it) => it.bottom + GAP + box.height), ...taken.map((it) => it.top - GAP)];
  const isFree = (bottom: number) => bottom <= visible.bottom && bottom - box.height >= visible.top && taken.every((it) => bottom <= it.top || bottom - box.height >= it.bottom);
  const place = places.find(isFree) ?? places[0]!;
  message.style.bottom = `${box.bottom - place}px`;
}

export interface RefusedEditNotice {
  /** The status region the message shows in. */
  readonly region: HTMLElement;
  /** Whether the last refused edit had a reason to give, shown here or left to the page. */
  readonly isExplained: boolean;
  refused(edit: RefusedEdit): void;
  /** Takes the message away when the person's own edit or caret moved on; a collaborator's change leaves it. */
  onChange(change: EditorChange): void;
  clear(): void;
}

/**
 * Tells the page with `molat-edit-refused` on `host`, then shows the message unless the page prevented that.
 * One reason is told once while it stands: until the person's next change of the text or the caret, a refusal
 * for another reason (or none), Escape, or focus leaving the text. So a held key says it once.
 */
export function createRefusedEditNotice(host: HTMLElement, surface: HTMLElement, controller: EditorController, view: () => EditorView | null, actors: readonly Actor[]): RefusedEditNotice {
  const region = surface.ownerDocument.createElement("div");
  region.className = "molat-refused-edit";
  region.setAttribute("role", "status");
  let standing: RefusedEditDetail | null = null;

  const clear = () => {
    standing = null;
    if (region.firstChild) region.replaceChildren();
  };
  const refused = (edit: RefusedEdit) => {
    const code = refusedEditCode(edit, controller.doc);
    if (code === null) return clear();
    if (standing?.code === code && standing.command === edit.command) return;
    const detail: RefusedEditDetail = { command: edit.command, code, message: messages[code] };
    standing = detail;
    const isShown = host.dispatchEvent(new CustomEvent("molat-edit-refused", { detail, cancelable: true }));
    // A listener may have changed the document, or taken the editor down.
    if (standing !== detail) return;
    if (!isShown) return region.replaceChildren();
    if (region.textContent === detail.message) return;
    const message = region.ownerDocument.createElement("p");
    message.className = "molat-refused-edit-message";
    message.textContent = detail.message;
    region.replaceChildren(message);
    const mounted = view();
    if (mounted) keepInSight(message, mounted, controller);
  };

  surface.addEventListener("blur", clear);
  // Only listens: Escape keeps what else it does.
  surface.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.isComposing) clear();
  });
  return {
    region,
    get isExplained() {
      return standing !== null;
    },
    refused,
    clear,
    onChange: ({ actor }) => {
      if (actors.some((own) => own.kind === actor.kind && own.id === actor.id)) clear();
    },
  };
}
