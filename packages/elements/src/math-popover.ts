import type { BlockId, EditorController, Inline, RunOptions, Selection } from "@molat/engine";
import { isTextRun } from "@molat/engine";
import { drawMath, INLINE_MATH, MATH_BLOCK } from "@molat/view";
import "@ui-sdk/web/popover";
import { findBlock, selectionStart } from "./doc-reading.ts";
import { define, EditorElement, setMarkup, uniqueId } from "./editor-element.ts";
import { icons } from "./icons.ts";
import { lastInputWasKeyboard, markInstant } from "./input-modality.ts";
import { selectionAnchor } from "./selection-anchor.ts";
import { focusText, isInText } from "./shown-views.ts";
import { closeForReading, isReadOnly, runEdit } from "./read-only.ts";

type PopoverElement = HTMLElement & {
  open: boolean;
  api: { open(options?: { anchor?: unknown }): Promise<unknown>; close(): boolean };
};

/** An equation in the document: a block, or an atom at `offset` of a text block. */
interface PlacedMath {
  readonly blockId: BlockId;
  readonly offset: number | null;
  readonly tex: string;
}

/** What the field is for: an equation that is there, or a new one and the options its insert runs with. */
type Task = { readonly edits: PlacedMath } | { readonly inserts: "block" | "inline"; readonly options: () => RunOptions };

const messages = {
  refused: "Couldn't put an equation here.",
  gone: "Someone else changed or removed this equation. Close this to see the text as it is now.",
  unavailable: "The preview couldn't load. The equation is kept as you type it.",
};

/**
 * `<molat-math-popover>`: edits an equation as TeX, with a preview of it as you type. It opens from a click on an
 * equation, or from Enter or Alt+F10 while one is selected; `insert()` opens it for a new one. Enter applies (Shift+Enter
 * starts a new line), Escape leaves the text as it was, and a press outside keeps what was typed.
 * With the `popup-only` attribute it opens only through `insert()` (the slash menu has one of its own).
 */
export class MolatMathPopover extends EditorElement {
  readonly #noteId = uniqueId("molat-math-note");
  readonly #anchor = selectionAnchor(() => this.controller);
  #task: Task | null = null;
  #listening: AbortController | null = null;
  // Held from the start: without top-layer support ui-sdk moves open content to <body>.
  #parts!: {
    popover: PopoverElement;
    content: HTMLElement;
    field: HTMLTextAreaElement;
    preview: HTMLElement;
    note: HTMLElement;
    apply: HTMLButtonElement;
    remove: HTMLButtonElement;
  };

  /** Whether the popover is open. */
  get isOpen(): boolean {
    return this.#parts?.popover.open ?? false;
  }

  /** Opens for the selected equation. Returns whether one is selected. */
  edit(): boolean {
    const controller = this.controller;
    const math = controller && this.#parts && !isReadOnly(controller) ? selectedMath(controller) : null;
    if (!math) return false;
    this.#open({ edits: math }, math.tex);
    return true;
  }

  /** Opens at the caret for a new equation. `options` is read when it is inserted, and its steps run in the same undo step. */
  insert(kind: "block" | "inline", options: () => RunOptions = () => ({})): void {
    if (!this.controller || !this.#parts || isReadOnly(this.controller)) return;
    this.#open({ inserts: kind, options }, "");
  }

  /** Alt+F10 in the text: opens for the selected equation. */
  focusFloatingMenu(): boolean {
    return !this.hasAttribute("popup-only") && this.edit();
  }

  protected build(): void {
    setMarkup(this, `
      <ui-popover class="molat-math-popover">
        <ui-popover-content class="molat-popup molat-math-popover-content" aria-label="Equation"
          initial-focus=".molat-math-field" side="bottom" side-offset="8" collision-padding="8" final-focus="none">
          <form class="molat-math-form" novalidate>
            <div class="molat-math-preview"></div>
            <div class="molat-math-row">
              <textarea class="molat-math-field" name="tex" rows="1" aria-label="Equation in TeX" aria-describedby="${this.#noteId}"
                placeholder="Type TeX, like \\frac{a}{b}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></textarea>
              <button type="submit" class="molat-button">${icons.check}</button>
              <button type="button" class="molat-button" data-action="remove" aria-label="Remove equation">${icons.removeLink}</button>
            </div>
          </form>
          <p class="molat-math-field-note" id="${this.#noteId}" hidden></p>
        </ui-popover-content>
      </ui-popover>
    `);
    this.#parts = {
      popover: this.querySelector("ui-popover")!,
      content: this.querySelector("ui-popover-content")!,
      field: this.querySelector("textarea")!,
      preview: this.querySelector(".molat-math-preview")!,
      note: this.querySelector(".molat-math-field-note")!,
      apply: this.querySelector('button[type="submit"]')!,
      remove: this.querySelector('button[data-action="remove"]')!,
    };
    const { popover, field, remove } = this.#parts;
    this.querySelector("form")!.addEventListener("submit", (event) => {
      event.preventDefault();
      this.#apply();
    });
    field.addEventListener("input", () => void this.#preview());
    field.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      this.#apply();
    });
    remove.addEventListener("click", () => this.#change(""));
    popover.addEventListener("openchange", (event) => {
      const { value, reason } = (event as CustomEvent<{ value: boolean; reason: string }>).detail;
      if (value || reason === "imperative") return;
      markInstant(this.#parts.content);
      const controller = this.controller;
      if (reason === "escape-key") {
        if (controller) focusText(controller);
      } else if (field.value.trim() !== "") this.#write(field.value);
      this.#task = null;
    });
  }

  protected update(controller: EditorController): void {
    if (isReadOnly(controller)) closeForReading(controller, this.#parts.popover, this.#parts.content);
    if (this.#listening || this.hasAttribute("popup-only")) return;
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
      const offset = offsetOfMath(findBlock(controller.doc, blockId)?.content ?? [], count);
      if (offset === null || !select(controller, { kind: "text", anchor: { blockId, offset }, head: { blockId, offset: offset + 1 } })) return;
    }
    this.edit();
  };

  #open(task: Task, tex: string): void {
    const { popover, content, field, preview, apply, remove } = this.#parts;
    this.#task = task;
    const isNew = "inserts" in task;
    field.value = tex;
    preview.replaceChildren();
    apply.setAttribute("aria-label", isNew ? "Insert equation" : "Apply equation");
    remove.hidden = isNew;
    void this.#preview();
    // Opened from the slash menu it follows the keyboard, so it never animates.
    markInstant(content, isNew || lastInputWasKeyboard());
    void popover.api.open({ anchor: this.#anchor });
    // The popover moves focus a frame later: what is typed until then would go into the text.
    if (lastInputWasKeyboard()) field.focus({ preventScroll: true });
    field.setSelectionRange(tex.length, tex.length);
  }

  /** Draws what is typed. While it can't be drawn (it is half typed, say) the last drawing stays, and a note says why. */
  async #preview(): Promise<void> {
    const { field, preview, note } = this.#parts;
    const tex = field.value;
    const drawing = this.ownerDocument.createElement("div");
    const isEmpty = tex.trim() === "";
    const problem = isEmpty ? null : await drawMath(drawing, tex, true).catch(() => messages.unavailable);
    if (field.value !== tex) return;
    if (isEmpty) preview.replaceChildren();
    else if (problem === null) preview.replaceChildren(...drawing.childNodes);
    preview.toggleAttribute("data-stale", problem !== null);
    this.#say(problem);
    note.classList.remove("molat-danger");
  }

  #say(message: string | null): void {
    const { note } = this.#parts;
    note.hidden = message === null;
    note.textContent = message ?? "";
  }

  #apply(): void {
    this.#change(this.#parts.field.value);
  }

  /** Writes the TeX and closes, or says why it can't. */
  #change(tex: string): void {
    const controller = this.controller;
    if (!controller) return;
    const problem = this.#write(tex);
    if (problem) {
      this.#say(problem);
      this.#parts.note.classList.add("molat-danger");
      return;
    }
    this.#task = null;
    markInstant(this.#parts.content);
    this.#parts.popover.api.close();
    focusText(controller);
  }

  /** Puts `tex` in the document in one undo step; empty takes the equation out. Returns why it couldn't, or null. */
  #write(tex: string): string | null {
    const controller = this.controller;
    const task = this.#task;
    if (!controller || !task) return null;
    const written = tex.trim();
    if ("inserts" in task) {
      if (written === "") return null;
      const type = task.inserts === "block" ? MATH_BLOCK : INLINE_MATH;
      return runEdit(controller, "insertAtom", { type, attrs: { tex: written } }, task.options()).ok ? null : messages.refused;
    }
    const { blockId, offset } = task.edits;
    if (written !== "" && written === task.edits.tex.trim()) return null;
    if (offset === null) {
      if (findBlock(controller.doc, blockId)?.type !== MATH_BLOCK) return messages.gone;
      if (written !== "") return runEdit(controller, "setBlockAttrs", { blockId, attrs: { tex: written } }).ok ? null : messages.refused;
      if (!select(controller, { kind: "blocks", blockIds: [blockId] })) return messages.gone;
    } else if (selectedMath(controller)?.tex !== task.edits.tex) return messages.gone;
    // The selection has followed the equation through other people's edits.
    const result = written === "" ? runEdit(controller, "deleteSelection") : runEdit(controller, "insertAtom", { type: INLINE_MATH, attrs: { tex: written } });
    return result.ok ? null : messages.refused;
  }
}

function select(controller: EditorController, to: Selection): boolean {
  return controller.apply({ ops: [], actor: controller.actor, selectionBefore: controller.selection, selectionAfter: to, addToHistory: false }).ok;
}

const texOf = (attrs: Readonly<Record<string, unknown>> | undefined): string => (typeof attrs?.tex === "string" ? attrs.tex : "");

/** The equation that is all that is selected, or null. */
function selectedMath(controller: EditorController): PlacedMath | null {
  const { selection, doc } = controller;
  if (selection.kind === "blocks") {
    const block = selection.blockIds.length === 1 ? findBlock(doc, selection.blockIds[0]!) : undefined;
    return block?.type === MATH_BLOCK ? { blockId: block.id, offset: null, tex: texOf(block.attrs) } : null;
  }
  const { anchor, head } = selection;
  if (anchor.blockId !== head.blockId || Math.abs(anchor.offset - head.offset) !== 1) return null;
  const { blockId, offset } = selectionStart(selection)!;
  let at = 0;
  for (const inline of findBlock(doc, blockId)?.content ?? []) {
    if (at === offset && !isTextRun(inline) && inline.type === INLINE_MATH) return { blockId, offset, tex: texOf(inline.attrs) };
    at += isTextRun(inline) ? inline.text.length : 1;
    if (at > offset) return null;
  }
  return null;
}

/** Where the equation with `count` others before it is in `content`. */
function offsetOfMath(content: readonly Inline[], count: number): number | null {
  let offset = 0;
  let before = 0;
  for (const inline of content) {
    if (!isTextRun(inline) && inline.type === INLINE_MATH && before++ === count) return offset;
    offset += isTextRun(inline) ? inline.text.length : 1;
  }
  return null;
}

define("molat-math-popover", MolatMathPopover);

declare global {
  interface HTMLElementTagNameMap {
    "molat-math-popover": MolatMathPopover;
  }
}
