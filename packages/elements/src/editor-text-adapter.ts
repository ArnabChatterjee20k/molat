// Lets a ui-sdk trigger menu read and edit the text around the caret through an
// EditorController. Offsets count inside the caret's text block, as Points do.
import type { Actor, EditorController, Operation, Selection } from "@molat/engine";
import type { EditorChange as TextChange, TextEditorAdapter } from "@ui-sdk/web/trigger-menu";
import { blockText, findBlock } from "./doc-reading.ts";
import { screenRectOf } from "./shown-views.ts";
import { isReadOnly } from "./read-only.ts";

/** The text block the caret is in, when the selection is a caret or a range inside one block. */
function caretBlockId(selection: Selection): string | null {
  if (selection.kind !== "text" || selection.anchor.blockId !== selection.head.blockId) return null;
  return selection.head.blockId;
}

/**
 * The adapter changes text as `controller.actor`, and only that actor's edits count as the person
 * typing here: a collaborator typing "/" never opens this person's menu.
 */
export function editorTextAdapter(controller: EditorController, surface: HTMLElement): TextEditorAdapter {
  let composing = false;
  const hasFocus = () => {
    const active = surface.ownerDocument.activeElement;
    return active !== null && (active === surface || surface.contains(active));
  };

  return {
    get element() {
      return surface.isConnected ? surface : undefined;
    },
    textBefore(length) {
      const selection = controller.selection;
      const blockId = caretBlockId(selection);
      if (!blockId || selection.kind !== "text") return null;
      const text = blockText(findBlock(controller.doc, blockId));
      const end = selection.head.offset;
      const offset = Math.max(0, end - length);
      return { text: text.slice(offset, end), offset };
    },
    selection() {
      const selection = controller.selection;
      if (!hasFocus() || !caretBlockId(selection) || selection.kind !== "text") return null;
      const { anchor, head } = selection;
      return { start: Math.min(anchor.offset, head.offset), end: Math.max(anchor.offset, head.offset) };
    },
    rectAt(offset) {
      const blockId = caretBlockId(controller.selection);
      if (!blockId) return null;
      const point = { blockId, offset };
      return screenRectOf(controller, { kind: "text", anchor: point, head: point });
    },
    replace(range, content) {
      const blockId = caretBlockId(controller.selection);
      if (!blockId || isReadOnly(controller)) return;
      const text = typeof content === "string" ? content : content.label;
      const ops: Operation[] = [...queryRemoval(blockId, range).ops];
      if (text) {
        const marks = controller.activeMarks();
        ops.push({ type: "insert_inline", blockId, offset: range.start, inlines: [{ text, ...(marks.length ? { marks } : {}) }] });
      }
      if (ops.length === 0) return;
      const caret = { blockId, offset: range.start + text.length };
      controller.apply({ ops, actor: controller.actor, selectionBefore: controller.selection, selectionAfter: { kind: "text", anchor: caret, head: caret } });
    },
    subscribe(listener) {
      const unsubscribe = controller.subscribe((change) => {
        const blockId = caretBlockId(change.transaction.selectionBefore ?? controller.selection);
        let reported = false;
        for (const op of change.transaction.ops) {
          const edit = textEdit(op, blockId, !change.isRemote && isSameActor(change.actor, controller.actor));
          if (edit) {
            listener(edit);
            reported = true;
          }
        }
        if (!reported && (change.selectionChanged || change.docChanged)) listener({ type: "selection" });
      });
      const onCompositionStart = () => {
        composing = true;
        listener({ type: "compositionstart" });
      };
      const onCompositionEnd = () => {
        composing = false;
        listener({ type: "compositionend" });
      };
      surface.addEventListener("compositionstart", onCompositionStart);
      surface.addEventListener("compositionend", onCompositionEnd);
      return () => {
        unsubscribe();
        surface.removeEventListener("compositionstart", onCompositionStart);
        surface.removeEventListener("compositionend", onCompositionEnd);
      };
    },
    composing: () => composing,
  };
}

/** The ops removing `range` (a trigger and its query) from a text block, with the caret left where it started. */
export function queryRemoval(blockId: string, range: { readonly start: number; readonly end: number }): { ops: Operation[]; selectionAfter: Selection } {
  const caret = { blockId, offset: range.start };
  const ops: Operation[] = range.end > range.start ? [{ type: "remove_inline", blockId, offset: range.start, length: range.end - range.start }] : [];
  return { ops, selectionAfter: { kind: "text", anchor: caret, head: caret } };
}

function isSameActor(a: Actor, b: Actor): boolean {
  return a.kind === b.kind && a.id === b.id;
}

function textEdit(op: Operation, blockId: string | null, user: boolean): TextChange | null {
  if (op.type === "insert_inline" && op.blockId === blockId) {
    const inserted = op.inlines.map((inline) => ("text" in inline ? inline.text : "￼")).join("");
    return { type: "input", inserted, range: { start: op.offset, end: op.offset }, user };
  }
  if (op.type === "remove_inline" && op.blockId === blockId) {
    return { type: "input", inserted: "", range: { start: op.offset, end: op.offset + op.length }, user };
  }
  return null;
}
