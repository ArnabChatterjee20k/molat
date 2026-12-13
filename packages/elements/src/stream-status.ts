import type { EditorController } from "@molat/engine";
import type { StreamSession } from "@molat/format";
import { define, EditorElement, setMarkup } from "./editor-element.ts";

/** How much of the unfinished text the element shows: the end of it, which is where the model is writing. */
const SHOWN_PENDING_LENGTH = 400;

/**
 * `<molat-stream-status>`: shows an AI answer that is still arriving. While the session streams it
 * shows the text that isn't part of a block yet and a Cancel button; Escape cancels too. If the
 * stream fails it says so and offers to remove what arrived. Set `session` from `startStreamSession`.
 * Place it under the editor, where the answer is being written.
 */
export class MolatStreamStatus extends EditorElement {
  protected static override readonly earlyProperties: readonly string[] = ["controller", "session"];

  #session: StreamSession | null = null;
  #unsubscribe: (() => void) | null = null;
  #isBuilt = false;
  #parts!: { body: HTMLElement; label: HTMLElement; pending: HTMLElement; cancel: HTMLButtonElement; cancelLabel: HTMLElement };
  readonly #onKeydown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || event.defaultPrevented || this.#session?.state !== "streaming") return;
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
    this.#unsubscribe = session?.subscribe(() => this.#render()) ?? null;
    this.#render();
  }

  override connectedCallback(): void {
    super.connectedCallback();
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
        <button type="button" class="molat-button molat-stream-status-cancel" data-action="cancel"><span></span></button>
      </div>
    `);
    const cancel = this.querySelector<HTMLButtonElement>("button")!;
    this.#parts = {
      body: this.querySelector(".molat-stream-status-body")!,
      label: this.querySelector(".molat-stream-status-label")!,
      pending: this.querySelector(".molat-stream-status-pending")!,
      cancel,
      cancelLabel: cancel.querySelector("span")!,
    };
    cancel.addEventListener("click", () => this.#cancel());
    this.#isBuilt = true;
    this.#render();
  }

  protected update(_controller: EditorController): void {}

  #cancel(): void {
    this.#session?.cancel();
    this.controller?.focus();
  }

  #render(): void {
    if (!this.#isBuilt) return;
    const { body, label, pending, cancelLabel } = this.#parts;
    const session = this.#session;
    const state = session?.state;
    body.hidden = state !== "streaming" && state !== "failed";
    if (body.hidden || !session) return;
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
