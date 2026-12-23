import type { BlockId, EditorController, Inline, RunOptions, Selection } from "@molat/engine";
import { isTextRun } from "@molat/engine";
import { drawMath, INLINE_MATH, MATH_BLOCK } from "@molat/view";
import "@ui-sdk/web/popover";
import { findBlock, selectionStart } from "./doc-reading.ts";
import { define, EditorElement, setMarkup, uniqueId } from "./editor-element.ts";
import { icons } from "./icons.ts";
import { lastInputWasKeyboard, markInstant } from "./input-modality.ts";
import type { MathField } from "./math-field.ts";
import { closeForReading, isReadOnly, runEdit } from "./read-only.ts";
import { selectionAnchor } from "./selection-anchor.ts";
import { focusText, isInText } from "./shown-views.ts";

/** An equation in the document: a block, or an atom at `offset` of a text block. */
interface PlacedMath {
  readonly blockId: BlockId;
  readonly offset: number | null;
  readonly tex: string;
}

/** What the field is for: an equation that is there, or a new one and the options its insert runs with. */
export type MathTask = { readonly edits: PlacedMath } | { readonly inserts: "block" | "inline"; readonly options: () => RunOptions };

/**
 * `<molat-math-popover>`: edits an equation as TeX, with a preview of it as you type. It opens from a click on an
 * equation, or from Enter or Alt+F10 while one is selected; `insert()` opens it for a new one. Enter applies (Shift+Enter
 * starts a new line), Escape leaves the text as it was, and a press outside keeps what was typed.
 * With the `popup-only` attribute it opens only through `insert()` (the slash menu has one of its own).
 */
export class MolatMathPopover extends EditorElement {
  #field: MathField | null = null;
  #loading: Promise<MathField> | null = null;
  #listening: AbortController | null = null;

  /** Whether the popover is open. */
  get isOpen(): boolean {
    return this.#field?.isOpen ?? false;
  }

  /** Opens for the selected equation. Returns whether one is selected. */
  edit(): boolean {
    const controller = this.controller;
    const math = controller && !isReadOnly(controller) ? selectedMath(controller) : null;
    if (!math) return false;
    this.#open({ edits: math }, math.tex);
    return true;
  }

  /** Opens at the caret for a new equation. `options` is read when it is inserted, and its steps run in the same undo step. */
  insert(kind: "block" | "inline", options: () => RunOptions = () => ({})): void {
    if (!this.controller || isReadOnly(this.controller)) return;
    this.#open({ inserts: kind, options }, "");
  }

  /** Alt+F10 in the text: opens for the selected equation. */
  focusFloatingMenu(): boolean {
    return !this.hasAttribute("popup-only") && this.edit();
  }

  protected build(): void {
    // The field is written when it is first needed.
  }

  /** Loads the field, so it opens at once when asked for. */
  load(): Promise<MathField> {
    this.#loading ??= import("./math-field.ts").then(
      ({ MathField }) => (this.#field = new MathField(this, mathFieldParts)),
      (error: unknown) => {
        // The next time tries again.
        this.#loading = null;
        throw error;
      },
    );
    return this.#loading;
  }

  #open(task: MathTask, tex: string): void {
    if (this.#field) return this.#field.open(task, tex);
    this.load().then((field) => {
      // The text may have changed, or something else been selected, meanwhile.
      const controller = this.controller;
      if (controller && !isReadOnly(controller) && ("inserts" in task || selectedMath(controller)?.tex === tex)) field.open(task, tex);
    }).catch(() => {});
  }

  protected update(controller: EditorController): void {
    if (isReadOnly(controller)) this.#field?.closeForReading();
    if (this.hasAttribute("popup-only")) return;
    if (!this.#field && selectedMath(controller)) this.load().catch(() => {});
    if (this.#listening) return;
    this.#listening = new AbortController();
    const options = { capture: true, signal: this.#listening.signal };
    // On the page rather than the text box, so it works whichever view shows the text, and before the view takes the key.
    this.ownerDocument.addEventListener("keydown", this.#onKeyDown, options);
    this.ownerDocument.addEventListener("click", this.#onClick, options);
  }

  protected override release(): void {
    this.#listening?.abort();
    this.#listening = null;
  }

  readonly #onKeyDown = (event: KeyboardEvent): void => {
    const controller = this.controller;
    if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing || event.defaultPrevented) return;
    if (!controller || !isInText(controller, event.composedPath()[0] as Node) || !this.edit()) return;
    event.preventDefault();
    event.stopPropagation();
  };

  readonly #onClick = (event: MouseEvent): void => {
    const controller = this.controller;
    const target = event.composedPath()[0];
    if (!controller || event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey || !(target instanceof Element) || !isInText(controller, target)) return;
    if (isReadOnly(controller)) return;
    const drawn = target.closest<HTMLElement>(`[data-atom="${INLINE_MATH}"], [data-type="${MATH_BLOCK}"]`);
    const block = drawn?.closest<HTMLElement>("[data-block-id]");
    if (!drawn || !block) return;
    const blockId = block.dataset.blockId!;
    if (drawn === block) {
      if (!select(controller, { kind: "blocks", blockIds: [blockId] })) return;
    } else {
      // The nth equation drawn in a block is the nth in its content.
      const count = [...block.querySelectorAll(`[data-atom="${INLINE_MATH}"]`)].indexOf(drawn);
      const offset = mathIn(findBlock(controller.doc, blockId)?.content)[count]?.offset;
      if (offset === undefined || !select(controller, { kind: "text", anchor: { blockId, offset }, head: { blockId, offset: offset + 1 } })) return;
    }
    this.edit();
  };
}

/** Selects `to` without an undo step. Returns whether it could. */
export function select(controller: EditorController, to: Selection): boolean {
  return controller.apply({ ops: [], actor: controller.actor, selectionBefore: controller.selection, selectionAfter: to, addToHistory: false }).ok;
}

const texOf = (attrs: Readonly<Record<string, unknown>> | undefined): string => (typeof attrs?.tex === "string" ? attrs.tex : "");

/** The equation that is all that is selected, or null. */
export function selectedMath(controller: EditorController): PlacedMath | null {
  const { selection, doc } = controller;
  if (selection.kind === "blocks") {
    const block = selection.blockIds.length === 1 ? findBlock(doc, selection.blockIds[0]!) : undefined;
    return block?.type === MATH_BLOCK ? { blockId: block.id, offset: null, tex: texOf(block.attrs) } : null;
  }
  const { anchor, head } = selection;
  if (anchor.blockId !== head.blockId || Math.abs(anchor.offset - head.offset) !== 1) return null;
  const { blockId, offset } = selectionStart(selection)!;
  const math = mathIn(findBlock(doc, blockId)?.content).find((candidate) => candidate.offset === offset);
  return math ? { blockId, ...math } : null;
}

/** The equations in a line of text, in order. */
function mathIn(content: readonly Inline[] = []): { readonly offset: number; readonly tex: string }[] {
  let offset = 0;
  return content.flatMap((inline) => {
    const at = offset;
    offset += isTextRun(inline) ? inline.text.length : 1;
    return !isTextRun(inline) && inline.type === INLINE_MATH ? [{ offset: at, tex: texOf(inline.attrs) }] : [];
  });
}

/** What the field uses from modules the page has loaded already: importing them there would split the page's files. */
export const mathFieldParts = { closeForReading, drawMath, findBlock, focusText, icons, INLINE_MATH, lastInputWasKeyboard, markInstant, MATH_BLOCK, runEdit, select, selectedMath, selectionAnchor, setMarkup, uniqueId };

define("molat-math-popover", MolatMathPopover);

declare global {
  interface HTMLElementTagNameMap {
    "molat-math-popover": MolatMathPopover;
  }
}
