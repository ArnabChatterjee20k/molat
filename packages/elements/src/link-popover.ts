import { decodeCharacterReferences, isSafeHref, isSafeLinkUrl, type Attrs, type EditorController, type Mark, type Selection } from "@molat/engine";
import "@ui-sdk/web/popover";
import { isRangeSelection, markAround, markAt, selectionStart } from "./doc-reading.ts";
import { define, EditorElement, uniqueId, setMarkup } from "./editor-element.ts";
import { icons } from "./icons.ts";
import { markInstant } from "./input-modality.ts";
import { selectionAnchor } from "./selection-anchor.ts";
import { focusText } from "./shown-views.ts";

type PopoverElement = HTMLElement & {
  open: boolean;
  api: { open(options?: { anchor?: unknown }): Promise<unknown>; close(): boolean };
};

const messages = {
  invalid: "Enter a web address, like example.com",
  refused: "Couldn't change the link here. Select the text and try again.",
};

/**
 * What a typed link becomes: "example.com" and "//example.com" get https://, an email address gets mailto:.
 * Returns "" for empty text and null for text that isn't a link we allow, like a script URL, also
 * when its scheme is spelled with character references ("javascript&#58;…").
 * The engine's `isSafeLinkUrl` and `isSafeHref` decide what's allowed, the same rules every package uses.
 */
export function normalizeHref(text: string): string | null {
  const href = text.trim();
  if (!href) return "";
  if (href.length > MAX_LINK_LENGTH) return null;
  // Spaces or control characters inside: not an address (browsers drop them from schemes).
  if (/[\s\u0000-\u001f\u007f]/.test(href)) return null;
  // Safe as written but not once character references are decoded: they spell a scheme.
  if (isSafeLinkUrl(href) && !isSafeHref(href)) return null;
  // Protocol-relative ("//host/path", or with backslashes, which pages read as slashes): another
  // host, so it gets https: here, the way DOCX and PPTX export need it. One that only names another
  // host once references are decoded (and tabs or newlines dropped, as export does) is refused
  // rather than guessed at.
  if (isNetworkPath(href)) return withHttps(href.slice(2));
  if (isNetworkPath(decodeCharacterReferences(href).replace(/[\u0000- \u007f]/g, ""))) return null;
  return isSafeLinkUrl(href) && (hasScheme(href) || isRelative(href)) ? href : withScheme(href);
}

/** The longest address the field takes, in UTF-16 code units: well past real links, and bounds the work on a paste. */
const MAX_LINK_LENGTH = 16_384;

/** Whether the address starts with two slashes or backslashes: another host, with no scheme. */
export function isNetworkPath(href: string): boolean {
  return /^[\\/]{2}/.test(href);
}

/**
 * A protocol-relative address's host and path with https:, or null when no host follows. The host is
 * read the way a page reads it, with references decoded and control characters dropped, so "//:80" or
 * "//&#47;x.com" (no host, then a port or a path) is refused.
 */
export function withHttps(hostAndPath: string): string | null {
  const shown = decodeCharacterReferences(hostAndPath).replace(/[\u0000- \u007f]/g, "");
  if (!/^[^\\/:?#@]/.test(shown)) return null;
  const candidate = `https://${hostAndPath}`;
  return isSafeHref(candidate) ? candidate : null;
}

function hasScheme(href: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(href);
}

function isRelative(href: string): boolean {
  return /^(\/|#|\.\.?\/)/.test(href);
}

/** A bare address with the scheme it was meant to have, or null when it already names one we refuse. */
function withScheme(href: string): string | null {
  // "localhost:3000/docs" reads as a scheme to a URL parser; it's a host and port.
  if (hasScheme(href) && !/^[a-z0-9.-]+:\d+(?:[/?#]|$)/i.test(href)) return null;
  const candidate = isEmailAddress(href) ? `mailto:${href}` : `https://${href}`;
  return isSafeHref(candidate) ? candidate : null;
}

/**
 * Whether text reads as an email address: one "@", a name before it with no "/" or ":", and a domain
 * after it with no "/" and a "." that has text on both sides. Each test is one scan, so the work is
 * linear (a regex for this backtracks quadratically on a run of dots).
 */
function isEmailAddress(text: string): boolean {
  const at = text.indexOf("@");
  if (at <= 0 || text.indexOf("@", at + 1) !== -1) return false;
  const name = text.slice(0, at);
  const domain = text.slice(at + 1);
  if (name.includes("/") || name.includes(":") || domain.includes("/")) return false;
  const dot = domain.indexOf(".", 1);
  return dot !== -1 && dot < domain.length - 1;
}

/**
 * `<molat-link-popover>`: adds, edits, opens or removes the link on the selection.
 * The toolbar and the bubble menu call `edit()`; it opens beside the selection.
 */
export class MolatLinkPopover extends EditorElement {
  #hadLink = false;
  /** The href of the link the caret was in when the popover opened; a change applies to that whole link. */
  #caretLinkHref: string | null = null;
  readonly #errorId = uniqueId("molat-link-error");

  readonly #anchor = selectionAnchor(() => this.controller);
  // Held from the start: without top-layer support ui-sdk moves open content to <body>.
  #parts!: {
    popover: PopoverElement;
    content: HTMLElement;
    input: HTMLInputElement;
    open: HTMLAnchorElement;
    error: HTMLElement;
  };

  /** Whether the popover is open. */
  get isEditing(): boolean {
    return this.#parts?.popover.open ?? false;
  }

  /** Opens the popover for the selection's link, or for a new one. */
  edit(): void {
    const controller = this.controller;
    if (!controller || !this.#parts) return;
    const { popover, content, input, open } = this.#parts;
    const { href, target } = currentLink(controller);
    this.#hadLink = href !== null;
    this.#caretLinkHref = target !== null ? href : null;
    input.value = href ?? "";
    this.#showError(null);
    content.toggleAttribute("data-has-link", this.#hadLink);
    // A link someone pasted or an agent wrote may not be safe to open.
    const safeHref = href === null ? null : normalizeHref(href);
    if (safeHref) open.href = safeHref;
    else open.removeAttribute("href");
    open.hidden = !safeHref;
    markInstant(content);
    void popover.api.open({ anchor: this.#anchor });
  }

  protected build(): void {
    setMarkup(this, `
      <ui-popover class="molat-link-popover">
        <ui-popover-content class="molat-popup molat-link-popover-content" aria-label="Link"
          side="bottom" side-offset="8" collision-padding="8" final-focus="none">
          <form class="molat-link-form" novalidate>
            <input name="href" type="text" inputmode="url" class="molat-link-input" aria-label="Link address"
              placeholder="Paste or type a link" autocomplete="off" autocapitalize="off" spellcheck="false" />
            <button type="submit" class="molat-button" aria-label="Apply link">${icons.check}</button>
            <a class="molat-button" data-action="open" target="_blank" rel="noopener noreferrer" aria-label="Open link">${icons.openLink}</a>
            <button type="button" class="molat-button" data-action="remove" aria-label="Remove link">${icons.removeLink}</button>
          </form>
          <p class="molat-link-error" id="${this.#errorId}" hidden></p>
        </ui-popover-content>
      </ui-popover>
    `);
    this.#parts = {
      popover: this.querySelector("ui-popover")!,
      content: this.querySelector("ui-popover-content")!,
      input: this.querySelector("input")!,
      open: this.querySelector('a[data-action="open"]')!,
      error: this.querySelector(".molat-link-error")!,
    };
    this.querySelector("form")!.addEventListener("submit", (event) => {
      event.preventDefault();
      this.#apply();
    });
    this.#parts.input.addEventListener("input", () => this.#showError(null));
    this.querySelector('button[data-action="remove"]')!.addEventListener("click", () => this.#remove());
    this.#parts.popover.addEventListener("openchange", (event) => {
      const { value, reason } = (event as CustomEvent).detail;
      if (value || reason === "imperative") return;
      markInstant(this.#parts.content);
      if (reason === "escape-key" && this.controller) focusText(this.controller);
    });
  }

  protected update(_controller: EditorController): void {}

  #apply(): void {
    const controller = this.controller;
    if (!controller) return;
    const href = normalizeHref(this.#parts.input.value);
    if (href === null) {
      this.#showError(messages.invalid);
      return;
    }
    if (href === "" && !this.#hadLink) {
      this.#finish(controller);
      return;
    }
    this.#change(controller, href === "" ? null : href);
  }

  #remove(): void {
    const controller = this.controller;
    if (controller) this.#change(controller, null);
  }

  /**
   * Sets the link's address (keeping its other attrs, like a title), or removes it when
   * `href` is null. Closes only once the editor has made the change.
   */
  #change(controller: EditorController, href: string | null): void {
    const selection = controller.selection;
    const select = (to: Selection) =>
      controller.apply({ ops: [], actor: controller.actor, selectionBefore: controller.selection, selectionAfter: to, addToHistory: false }).ok;
    // With a caret inside a link, the command runs on the whole link, then the caret goes back
    // where it was: a selected link would be replaced by the next keystroke. The link is read
    // again now, since others may have edited the block while the popover was open.
    // Only the same link counts: someone may have put another one right at the caret.
    const linkHref = isRangeSelection(selection) ? null : this.#caretLinkHref;
    const link = currentLink(controller, linkHref === null ? undefined : (mark) => hrefOf(mark.attrs) === linkHref);
    const target = linkHref !== null ? link.target : null;
    if (linkHref !== null && !target) {
      this.#showError(messages.refused);
      return;
    }
    if (target && !select(target)) {
      this.#showError(messages.refused);
      return;
    }
    const isDone = (
      href === null
        ? controller.run("removeMark", { type: "link" })
        : controller.run("setMark", { type: "link", attrs: { ...link.attrs, href } })
    ).ok;
    if (target && !select(selection) && target.kind === "text") select({ kind: "text", anchor: target.head, head: target.head });
    if (!isDone) {
      this.#showError(messages.refused);
      return;
    }
    this.#finish(controller);
  }

  #finish(controller: EditorController): void {
    markInstant(this.#parts.content);
    this.#parts.popover.api.close();
    focusText(controller);
  }

  #showError(message: string | null): void {
    const { input, error } = this.#parts;
    error.hidden = message === null;
    error.textContent = message ?? "";
    if (message !== null) {
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", this.#errorId);
    } else {
      input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-describedby");
    }
  }
}

/**
 * The link the popover edits: the one the caret is in (or at the end of), covering the
 * whole link, or the one on the first character of a selected range.
 */
function currentLink(
  controller: EditorController,
  accepts?: (mark: Mark) => boolean,
): { href: string | null; attrs: Attrs | undefined; target: Selection | null } {
  const selection = controller.selection;
  const start = selectionStart(selection);
  if (!start) return { href: null, attrs: undefined, target: null };
  if (!isRangeSelection(selection)) {
    const span = markAround(controller.doc, start, "link", accepts);
    if (!span) return { href: null, attrs: undefined, target: null };
    const target: Selection = {
      kind: "text",
      anchor: { blockId: span.blockId, offset: span.from },
      head: { blockId: span.blockId, offset: span.to },
    };
    return { href: hrefOf(span.mark.attrs), attrs: span.mark.attrs, target };
  }
  const attrs = markAt(controller.doc, start, "link")?.attrs;
  return { href: hrefOf(attrs), attrs, target: null };
}

function hrefOf(attrs: Readonly<Record<string, unknown>> | undefined): string | null {
  const href = attrs?.["href"];
  return typeof href === "string" ? href : null;
}

define("molat-link-popover", MolatLinkPopover);

declare global {
  interface HTMLElementTagNameMap {
    "molat-link-popover": MolatLinkPopover;
  }
}
