// The field of `<molat-math-popover>` and what it does. Loaded when an equation is first selected or put in, so a page
// whose document has none doesn't load it.
import type { MathTask, MolatMathPopover, mathFieldParts } from "./math-popover.ts";

type PopoverElement = HTMLElement & {
  open: boolean;
  api: { open(options?: { anchor?: unknown }): Promise<unknown>; close(): boolean };
};

const messages = {
  refused: "Couldn't put an equation here.",
  gone: "Someone else changed or removed this equation. Close this to see the text as it is now.",
  unavailable: "The preview couldn't load. The equation is kept as you type it.",
};

/** The TeX field in its popover, inside `host`. `page` is what it uses from modules the page has loaded already. */
export class MathField {
  readonly #host: MolatMathPopover;
  readonly #page: typeof mathFieldParts;
  readonly #anchor;
  #task: MathTask | null = null;
  // Held from the start: without top-layer support ui-sdk moves open content to <body>.
  readonly #parts: {
    popover: PopoverElement;
    content: HTMLElement;
    field: HTMLTextAreaElement;
    preview: HTMLElement;
    note: HTMLElement;
    apply: HTMLButtonElement;
    remove: HTMLButtonElement;
  };

  constructor(host: MolatMathPopover, page: typeof mathFieldParts) {
    this.#host = host;
    this.#page = page;
    this.#anchor = page.selectionAnchor(() => host.controller);
    const { icons, markInstant, focusText } = page;
    const noteId = page.uniqueId("molat-math-note");
    page.setMarkup(host, `
      <ui-popover class="molat-math-popover">
        <ui-popover-content class="molat-popup molat-math-popover-content" aria-label="Equation"
          initial-focus=".molat-math-field" side="bottom" side-offset="8" collision-padding="8" final-focus="none">
          <form class="molat-math-form" novalidate>
            <div class="molat-math-preview"></div>
            <div class="molat-math-row">
              <textarea class="molat-math-field" name="tex" rows="1" aria-label="Equation in TeX" aria-describedby="${noteId}"
                placeholder="Type TeX, like \\frac{a}{b}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></textarea>
              <button type="submit" class="molat-button">${icons.check}</button>
              <button type="button" class="molat-button" data-action="remove" aria-label="Remove equation">${icons.removeLink}</button>
            </div>
          </form>
          <p class="molat-math-field-note" id="${noteId}" hidden></p>
        </ui-popover-content>
      </ui-popover>
    `);
    this.#parts = {
      popover: host.querySelector("ui-popover")!,
      content: host.querySelector("ui-popover-content")!,
      field: host.querySelector("textarea")!,
      preview: host.querySelector(".molat-math-preview")!,
      note: host.querySelector(".molat-math-field-note")!,
      apply: host.querySelector('button[type="submit"]')!,
      remove: host.querySelector('button[data-action="remove"]')!,
    };
    const { popover, field, remove } = this.#parts;
    host.querySelector("form")!.addEventListener("submit", (event) => {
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
      const controller = host.controller;
      if (reason === "escape-key") {
        if (controller) focusText(controller);
      } else if (field.value.trim() !== "") this.#write(field.value);
      this.#task = null;
    });
  }

  get isOpen(): boolean {
    return this.#parts.popover.open;
  }

  /** Closes for a text that has become read-only. */
  closeForReading(): void {
    if (this.#host.controller) this.#page.closeForReading(this.#host.controller, this.#parts.popover, this.#parts.content);
  }

  open(task: MathTask, tex: string): void {
    const { popover, content, field, preview, apply, remove } = this.#parts;
    this.#task = task;
    const isNew = "inserts" in task;
    field.value = tex;
    preview.replaceChildren();
    apply.setAttribute("aria-label", isNew ? "Insert equation" : "Apply equation");
    remove.hidden = isNew;
    void this.#preview();
    // Opened from the slash menu it follows the keyboard, so it never animates.
    this.#page.markInstant(content, isNew || this.#page.lastInputWasKeyboard());
    void popover.api.open({ anchor: this.#anchor });
    // The popover moves focus a frame later: what is typed until then would go into the text.
    if (this.#page.lastInputWasKeyboard()) field.focus({ preventScroll: true });
    field.setSelectionRange(tex.length, tex.length);
  }

  /** Draws what is typed. While it can't be drawn (it is half typed, say) the last drawing stays, and a note says why. */
  async #preview(): Promise<void> {
    const { field, preview, note } = this.#parts;
    const tex = field.value;
    const drawing = this.#host.ownerDocument.createElement("div");
    const isEmpty = tex.trim() === "";
    const problem = isEmpty ? null : await this.#page.drawMath(drawing, tex, true).catch(() => messages.unavailable);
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
    const controller = this.#host.controller;
    if (!controller) return;
    const problem = this.#write(tex);
    if (problem) {
      this.#say(problem);
      this.#parts.note.classList.add("molat-danger");
      return;
    }
    this.#task = null;
    this.#page.markInstant(this.#parts.content);
    this.#parts.popover.api.close();
    this.#page.focusText(controller);
  }

  /** Puts `tex` in the document in one undo step; empty takes the equation out. Returns why it couldn't, or null. */
  #write(tex: string): string | null {
    const controller = this.#host.controller;
    const task = this.#task;
    if (!controller || !task) return null;
    const written = tex.trim();
    if ("inserts" in task) {
      if (written === "") return null;
      const type = task.inserts === "block" ? this.#page.MATH_BLOCK : this.#page.INLINE_MATH;
      return this.#page.runEdit(controller, "insertAtom", { type, attrs: { tex: written } }, task.options()).ok ? null : messages.refused;
    }
    const { blockId, offset } = task.edits;
    if (written !== "" && written === task.edits.tex.trim()) return null;
    if (offset === null) {
      if (this.#page.findBlock(controller.doc, blockId)?.type !== this.#page.MATH_BLOCK) return messages.gone;
      if (written !== "") return this.#page.runEdit(controller, "setBlockAttrs", { blockId, attrs: { tex: written } }).ok ? null : messages.refused;
      if (!this.#page.select(controller, { kind: "blocks", blockIds: [blockId] })) return messages.gone;
    } else if (this.#page.selectedMath(controller)?.tex !== task.edits.tex) return messages.gone;
    // The selection has followed the equation through other people's edits.
    const result = written === "" ? this.#page.runEdit(controller, "deleteSelection") : this.#page.runEdit(controller, "insertAtom", { type: this.#page.INLINE_MATH, attrs: { tex: written } });
    return result.ok ? null : messages.refused;
  }
}
