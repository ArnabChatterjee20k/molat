import type { EditorController } from "@molat/engine";
import type { StreamSession } from "@molat/format";
import { define, EditorElement, setMarkup } from "./editor-element.ts";

/** How much of the unfinished text the element shows: the end of it, which is where the model is writing. */
const SHOWN_PENDING_LENGTH = 400;

/**
 * `<molat-stream-status>`: shows an AI answer that is still arriving. While the session streams it
 * shows the text that isn't part of a block yet and a Cancel button; Escape cancels too. If the
 * stream fails it says so and offers to remove what arrived. Set `session` from `startStreamSession`.
 * Place it right after the editor, in the same parent: it stays in sight at the bottom of the window while the
 * editor's text goes on below.
 */
export class MolatStreamStatus extends EditorElement {
  protected static override readonly earlyProperties: readonly string[] = ["controller", "session"];
  protected static override readonly needsController = false;

  #session: StreamSession | null = null;
  #unsubscribe: (() => void) | null = null;
  #isBuilt = false;
  /** Why the last Cancel did not work; shown until the next try or the next session. */
  #cancelError: string | null = null;
  #parts!: { body: HTMLElement; label: HTMLElement; pending: HTMLElement; problem: HTMLElement; cancel: HTMLButtonElement; cancelLabel: HTMLElement };
  readonly #onKeydown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || event.defaultPrevented || this.#session?.state !== "streaming" || !this.#isOwnEvent(event)) return;
    event.preventDefault();
    this.#cancel();
  };

  get session(): StreamSession | null {
    return this.#session;
  }

  set session(session: StreamSession | null) {
    if (session === this.#session) return;
    this.#unsubscribe?.();
    this.#session = session;
    this.#cancelError = null;
    this.#unsubscribe = session?.subscribe(() => this.#render()) ?? null;
    if (session && this.isConnected) this.fillIn();
    this.#render();
  }

  override connectedCallback(): void {
    super.connectedCallback();
    if (this.#session) this.fillIn();
    document.addEventListener("keydown", this.#onKeydown);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    document.removeEventListener("keydown", this.#onKeydown);
  }

  protected build(): void {
    setMarkup(this, `
      <div class="molat-stream-status-body" hidden>
        <span class="molat-stream-status-label"></span>
        <pre class="molat-stream-status-pending"></pre>
        <span class="molat-stream-status-problem" hidden></span>
        <button type="button" class="molat-button molat-stream-status-cancel" data-action="cancel"><span></span></button>
      </div>
    `);
    const cancel = this.querySelector<HTMLButtonElement>("button")!;
    this.#parts = {
      body: this.querySelector(".molat-stream-status-body")!,
      label: this.querySelector(".molat-stream-status-label")!,
      pending: this.querySelector(".molat-stream-status-pending")!,
      problem: this.querySelector(".molat-stream-status-problem")!,
      cancel,
      cancelLabel: cancel.querySelector("span")!,
    };
    cancel.addEventListener("click", () => this.#cancel());
    this.#isBuilt = true;
    this.#render();
  }

  protected update(_controller: EditorController): void {}

  /** Whether a key event comes from this element or from the editor it belongs to, not from another editor or control. */
  #isOwnEvent(event: Event): boolean {
    const path = event.composedPath();
    if (path.includes(this)) return true;
    const controller = this.controller;
    return controller !== null && path.some((node) => node instanceof Element && node.localName === "molat-editor" && (node as { controller?: unknown }).controller === controller);
  }

  /** Cancels the session; when that fails, says why and keeps the element, so what arrived can be removed another way. */
  #cancel(): void {
    const result = this.#session?.cancel();
    this.#cancelError = result && !result.ok ? result.error.message : null;
    this.#render();
  }

  #render(): void {
    if (!this.#isBuilt) return;
    const { body, label, pending, problem, cancelLabel } = this.#parts;
    const session = this.#session;
    const state = session?.state;
    const isHiding = state !== "streaming" && state !== "failed";
    // Hiding the element while Cancel has focus would drop focus to the page: it goes back to the editor.
    if (isHiding && !body.hidden && this.contains(document.activeElement)) this.controller?.focus();
    body.hidden = isHiding;
    if (body.hidden || !session) return;
    problem.hidden = this.#cancelError === null;
    problem.textContent = this.#cancelError === null ? "" : `Couldn't remove it: ${this.#cancelError}`;
    if (state === "failed") {
      label.textContent = `The answer stopped: ${session.error?.message ?? "the stream failed"}`;
      pending.hidden = true;
      cancelLabel.textContent = "Remove what arrived";
    } else {
      const text = session.pending;
      label.textContent = "Writing…";
      pending.hidden = text === "";
      pending.textContent = text.length > SHOWN_PENDING_LENGTH ? `…${text.slice(-SHOWN_PENDING_LENGTH)}` : text;
      cancelLabel.textContent = "Cancel (Esc)";
    }
  }
}

define("molat-stream-status", MolatStreamStatus);

declare global {
  interface HTMLElementTagNameMap {
    "molat-stream-status": MolatStreamStatus;
  }
}
