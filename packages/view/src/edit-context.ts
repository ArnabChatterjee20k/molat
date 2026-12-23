import type { BlockId, Point } from "@molat/engine";
import { isApplePlatform } from "./keymap.ts";
import { blockText } from "./render.ts";
import { positionInBlock } from "./selection.ts";
import { diffText } from "./text-change.ts";
import type { InputHost } from "./view.ts";

// The EditContext API (Chromium) isn't in TypeScript's DOM lib yet; these are the parts we use.
interface EditContextApi extends EventTarget {
  readonly text: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  updateText(rangeStart: number, rangeEnd: number, text: string): void;
  updateSelection(start: number, end: number): void;
  updateControlBounds(bounds: DOMRect): void;
  updateSelectionBounds(bounds: DOMRect): void;
  updateCharacterBounds(rangeStart: number, bounds: DOMRect[]): void;
}
interface TextUpdateEvent extends Event {
  readonly updateRangeStart: number;
  readonly updateRangeEnd: number;
  readonly text: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
}
interface CharacterBoundsUpdateEvent extends Event {
  readonly rangeStart: number;
  readonly rangeEnd: number;
}
type EditContextConstructor = new () => EditContextApi;

export function hasEditContext(win: Window | null | undefined): boolean {
  return !!win && "EditContext" in win;
}

/**
 * The text the EditContext sees: the text blocks from the selection's start to its end, joined by
 * "\n". Usually one block, so syncing it costs nothing on big documents.
 */
interface TextWindow {
  readonly blockIds: readonly BlockId[];
  /** Where each block's text starts in `text`. */
  readonly starts: readonly number[];
  readonly text: string;
}

export interface EditContextInput {
  /** Re-reads the model into the EditContext (text window, selection, bounds). */
  sync(): void;
  /** The document changed during a composition: re-render the preview where the text will land. */
  refreshComposition(): void;
  onKeyDown(event: KeyboardEvent): void;
  /** Commits the text being composed, if any, as the end of the composition would. */
  finishComposition(): void;
  detach(): void;
}

/** Input through EditContext: the browser never edits the DOM; we get text updates and render them. */
export function attachEditContext(host: InputHost): EditContextInput {
  const win = host.root.ownerDocument.defaultView as unknown as { EditContext: EditContextConstructor };
  const editContext = new win.EditContext();
  const root = host.root as HTMLElement & { editContext: EditContextApi | null };
  root.editContext = editContext;

  let textWindow: TextWindow = { blockIds: [], starts: [], text: "" };
  /** The block being composed in and its text when composition started. */
  /** The block being composed in (null: no caret, e.g. nothing left to type into), its text at the start, the caret. */
  let composition: { blockId: BlockId | null; before: string; caret: number } | null = null;

  const pointAt = (offset: number): Point | null => {
    for (let i = textWindow.blockIds.length - 1; i >= 0; i--) {
      if (offset >= textWindow.starts[i]!) return { blockId: textWindow.blockIds[i]!, offset: offset - textWindow.starts[i]! };
    }
    return null;
  };

  const offsetOf = (point: Point): number => {
    const i = textWindow.blockIds.indexOf(point.blockId);
    return i < 0 ? 0 : textWindow.starts[i]! + point.offset;
  };

  const updateBounds = () => {
    editContext.updateControlBounds(root.getBoundingClientRect());
    const rect = host.rectOfSelection();
    if (rect) editContext.updateSelectionBounds(rect);
  };

  const sync = () => {
    if (composition) return;
    const sel = host.controller.selection;
    const blockIds: BlockId[] = [];
    if (sel.kind === "text") {
      for (const entry of host.mapping.textBlocksBetween(sel.anchor.blockId, sel.head.blockId)) blockIds.push(entry.block.id);
    }
    const starts: number[] = [];
    let text = "";
    blockIds.forEach((id, i) => {
      if (i > 0) text += "\n";
      starts.push(text.length);
      const entry = host.tree.get(id);
      text += entry ? blockText(entry.block) : "";
    });
    textWindow = { blockIds, starts, text };
    if (editContext.text !== text) editContext.updateText(0, editContext.text.length, text);
    if (sel.kind === "text") {
      const a = offsetOf(sel.anchor);
      const h = offsetOf(sel.head);
      editContext.updateSelection(Math.min(a, h), Math.max(a, h));
    } else {
      editContext.updateSelection(0, 0);
    }
    updateBounds();
  };

  const showComposition = (caret: number) => {
    if (!composition?.blockId) return;
    composition.caret = caret;
    const change = diffText(composition.before, editContext.text, caret) ?? { from: caret, to: caret, text: "" };
    // Others may have edited the document since compositionstart: show the text where it will land.
    const at = host.mapDuringComposition({ blockId: composition.blockId, from: change.from, to: change.to });
    const entry = at && host.tree.get(at.blockId);
    if (!at || !entry) {
      // Someone removed the block: show the document as it is; the commit keeps the text nearby.
      host.render();
      return;
    }
    host.render(undefined, {
      blockId: at.blockId,
      composition: { from: at.from, to: at.to, text: change.text, marks: host.controller.activeMarks() },
    });
    const pos = positionInBlock(entry.contentDOM, at.from + (caret - change.from));
    host.root.ownerDocument.getSelection()?.collapse(pos.node, pos.offset);
  };

  /** The word or line delete the next text update makes. Its `beforeinput` comes right before it. */
  let deleting: string | null = null;
  const onBeforeInput = (e: Event) => {
    const { inputType } = e as InputEvent;
    deleting = /^delete(Word|SoftLine|HardLine)(Backward|Forward)$/.test(inputType) ? inputType : null;
  };

  const onTextUpdate = (e: Event) => {
    const deleteType = deleting;
    deleting = null;
    const event = e as TextUpdateEvent;
    if (composition) {
      showComposition(event.selectionStart - (textWindow.starts[0] ?? 0));
      host.showCaret();
      return;
    }
    const from = pointAt(event.updateRangeStart);
    const to = pointAt(event.updateRangeEnd);
    const sel = host.controller.selection;
    const isSelectionRange =
      sel.kind === "text" &&
      Math.min(offsetOf(sel.anchor), offsetOf(sel.head)) === event.updateRangeStart &&
      Math.max(offsetOf(sel.anchor), offsetOf(sel.head)) === event.updateRangeEnd;
    if (from && to && !isSelectionRange) host.setSelection({ kind: "text", anchor: from, head: to });
    if (event.text) host.insertTyped(event.text);
    else if (event.updateRangeStart !== event.updateRangeEnd) deleteType && !isSelectionRange ? host.deleteBesideCaret(deleteType) : host.run("deleteSelection");
    host.showCaret();
    sync();
  };

  const onCompositionStart = () => {
    const blockId = host.prepareComposition();
    sync();
    const entry = blockId && host.tree.get(blockId);
    const sel = host.controller.selection;
    composition = {
      blockId,
      before: entry ? blockText(entry.block) : "",
      caret: sel.kind === "text" ? sel.head.offset : 0,
    };
    host.beginComposition(blockId);
  };

  const onCompositionEnd = () => {
    const ending = composition;
    composition = null;
    if (!ending) {
      host.isComposing = false;
      return;
    }
    if (!ending.blockId) {
      host.endCompositionWithoutCaret(editContext.text);
      sync();
      return;
    }
    // The window is one block (the selection was collapsed at compositionstart), starting at 0.
    host.commitComposed(ending.blockId, diffText(ending.before, editContext.text, editContext.selectionEnd));
    sync();
  };

  const onCharacterBounds = (e: Event) => {
    const event = e as CharacterBoundsUpdateEvent;
    const rects: DOMRect[] = [];
    const range = host.root.ownerDocument.createRange();
    for (let i = event.rangeStart; i < event.rangeEnd; i++) {
      let point = pointAt(i);
      // Mid-composition, others' edits may have moved the text: measure where it is now.
      if (point && composition?.blockId === point.blockId) {
        const mapped = host.mapDuringComposition({ blockId: point.blockId, from: point.offset, to: point.offset });
        point = mapped && { blockId: mapped.blockId, offset: mapped.from };
      }
      const entry = point && host.tree.get(point.blockId);
      if (!point || !entry) {
        rects.push(new DOMRect());
        continue;
      }
      const start = positionInBlock(entry.contentDOM, point.offset);
      const end = positionInBlock(entry.contentDOM, point.offset + 1);
      range.setStart(start.node, start.offset);
      range.setEnd(end.node, end.offset);
      rects.push(range.getBoundingClientRect());
    }
    editContext.updateCharacterBounds(event.rangeStart, rects);
  };

  const isApple = isApplePlatform(host.root.ownerDocument.defaultView?.navigator);
  /** Whether Backspace or Delete with these modifiers takes a word or a line on this platform. Alt+Backspace elsewhere is undo or nothing. */
  const isWordOrLineKey = (event: KeyboardEvent) => (isApple ? event.altKey !== event.metaKey && !event.ctrlKey : event.ctrlKey && !event.altKey && !event.metaKey);

  const isCaret = (): boolean => {
    const sel = host.controller.selection;
    return sel.kind === "text" && sel.anchor.blockId === sel.head.blockId && sel.anchor.offset === sel.head.offset;
  };
  const isCaretAt = (edge: "start" | "end"): boolean => {
    const sel = host.controller.selection;
    if (sel.kind !== "text" || !isCaret()) return false;
    const entry = host.tree.get(sel.head.blockId);
    return sel.head.offset === (edge === "start" ? 0 : entry ? blockText(entry.block).length : 0);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || composition) return;
    // selectionchange can land after the next key (e.g. right after a click), and textupdate edits
    // whatever the EditContext was last told: bring the model and the window up to date first.
    host.readDOMSelection();
    // Deleting a word or line is the browser's, within the text it was given. At a block's edge it has none left to delete, so the blocks join.
    const isPlain = !event.ctrlKey && !event.metaKey && !event.altKey;
    let command: "deleteBackward" | "deleteForward" | null = null;
    // Beside whole blocks the browser has no text to delete either.
    const isWholeBlocks = host.controller.selection.kind === "blocks";
    // Mod+Alt+Enter belongs to the page (the suggestion shortcut), not to the editor: it never splits a block.
    const isPageShortcut = event.altKey && (event.ctrlKey || event.metaKey);
    if (event.key === "Enter" && isPageShortcut) return;
    // With something selected, another key for Cut outside a Mac: the browser sends a cut event, which copies it first.
    if (event.key === "Delete" && event.shiftKey && isPlain && !isApple && !isCaret()) return;
    if (event.key === "Enter") {
      event.preventDefault();
      return host.breakLine(event.shiftKey ? "insertHardBreak" : "splitBlock");
    }
    if (event.key === "Backspace" && (isPlain || (isWordOrLineKey(event) && (isWholeBlocks || isCaretAt("start"))))) command = "deleteBackward";
    else if (event.key === "Delete" && (isPlain || (isWordOrLineKey(event) && (isWholeBlocks || isCaretAt("end"))))) command = "deleteForward";
    if (!command) return;
    event.preventDefault();
    host.run(command);
  };

  const listeners: [EventTarget, string, (e: Event) => void][] = [
    [editContext, "textupdate", onTextUpdate],
    [editContext, "compositionstart", onCompositionStart],
    [editContext, "compositionend", onCompositionEnd],
    [editContext, "characterboundsupdate", onCharacterBounds],
    [root, "beforeinput", onBeforeInput],
    [root, "focus", () => sync()],
  ];
  for (const [target, type, fn] of listeners) target.addEventListener(type, fn);
  sync();

  return {
    sync,
    refreshComposition: () => {
      if (composition) showComposition(composition.caret);
    },
    onKeyDown,
    finishComposition: () => {
      if (composition) onCompositionEnd();
    },
    detach: () => {
      for (const [target, type, fn] of listeners) target.removeEventListener(type, fn);
      root.editContext = null;
    },
  };
}
