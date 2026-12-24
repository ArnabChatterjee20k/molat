import "@ui-sdk/web/popover";
import { isBackendError, type BackendErrorKind } from "@molat/backend";
import { isSafeLinkUrl } from "@molat/engine";
import { adoptEarlyProperties, define, setMarkup, uniqueId } from "./editor-element.ts";
import { markInstant, trackInput } from "./input-modality.ts";

// On the server there is no HTMLElement; the class still loads and nothing registers.
const ElementBase = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

/** A pull request that asks to take the branch's changes over. The same shape as `@molat/backend-git`'s `GitHubPullRequest`. */
export interface ProposedChanges {
  readonly number: number;
  /** Its page, an https address. */
  readonly url: string;
  /** False when it was open already. */
  readonly isNew: boolean;
}

/** The branch a document is saved to, and what this person may do with it. Leave `start` and `propose` out for a reader. */
export interface DocumentBranch {
  /** The branch the document is loaded from and saved to. */
  readonly name: string;
  /** The branch others read, such as `main`: new branches start from it, and changes are proposed to it. */
  readonly into: string;
  /** A name to offer for a branch of this person's own, such as `ann/welcome`. */
  readonly suggestedName?: string;
  /**
   * Starts the branch `name` from `into`, or takes the one there is, and moves the document to it, with the text that isn't
   * saved yet. Then set the bar's `branch` to the new one, or load the page again. Offered while the document is on `into`.
   */
  start?(name: string): Promise<void>;
  /** Saves the document, then asks to take the branch's changes into `into`. Offered while the document is on another branch. */
  propose?(title: string): Promise<ProposedChanges>;
}

// Here and not in icons.ts, which a page that only writes loads too.
const branchIcon = '<svg class="molat-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="4.5" cy="3.75" r="1.5"/><circle cx="4.5" cy="12.25" r="1.5"/><circle cx="11.5" cy="5.25" r="1.5"/><path d="M4.5 5.25v5.5M11.5 6.75c0 2.25-3.5 2-6.5 3.5"/></svg>';

type PopoverElement = HTMLElement & { open: boolean; api: { close(): boolean } };
type Task = "start" | "propose";

/** GitHub's own limits: a title has at most 256 characters, a branch name 255 bytes. */
const longestInput: Readonly<Record<Task, number>> = { start: 200, propose: 256 };
/** The most characters of a branch's name the bar shows. */
const maxShownName = 60;

interface Parts {
  name: HTMLElement;
  popover: PopoverElement;
  trigger: HTMLButtonElement;
  content: HTMLElement;
  heading: HTMLElement;
  explanation: HTMLElement;
  label: HTMLElement;
  input: HTMLInputElement;
  error: HTMLElement;
  submit: HTMLButtonElement;
  link: HTMLAnchorElement;
  status: HTMLElement;
}

const shownName = (name: string): string => {
  const characters = [...name.slice(0, 2 * maxShownName + 2)];
  return characters.length > maxShownName ? `${characters.slice(0, maxShownName - 1).join("")}…` : name;
};

const failures: Readonly<Partial<Record<BackendErrorKind, string>>> = {
  offline: "You are offline. Try again once you are connected.",
  unauthorized: "Your sign-in has expired. Sign in again, then try once more.",
  "rate-limited": "There were too many requests. Try again in a few minutes.",
};

/** What a failed start or proposal tells the person, by the backend's error kind. */
function failureText(task: Task, error: unknown, into: string): string {
  const kind = isBackendError(error) ? error.kind : undefined;
  if (kind && failures[kind]) return failures[kind];
  if (task === "start") {
    if (kind === "conflict") return "That branch has another version of this document. Choose another name.";
    if (kind === "invalid") return "This branch can't be started. Try another name, with letters, numbers and dashes.";
    if (kind === "not-found") return `The branch ${into} can't be found, so none can start from it.`;
    if (kind === "forbidden") return "You don't have permission to start a branch here.";
    return "The branch can't be started right now. Try again.";
  }
  if (kind === "conflict") return "Someone else changed the document first. Choose which version to keep, then propose again.";
  if (kind === "invalid") return `There is nothing to propose: this branch has no changes that ${into} doesn't have. If it does, this repository doesn't allow the pull request.`;
  if (kind === "not-found") return "This branch can't be found anymore. It may have been deleted.";
  if (kind === "forbidden") return "You don't have permission to save here or to open pull requests.";
  if (kind === "too-large") return "The title is too long.";
  return "The changes can't be proposed right now. Try again.";
}

/**
 * `<molat-branch-bar>`: which branch the document is on, and the next step from there. On the branch others read it offers
 * "Start a branch", on any other "Propose changes", which asks for a title and then shows the pull request's link in its place.
 * Set `branch`. `@molat/elements/editing` doesn't register it: import `@molat/elements`.
 */
export class MolatBranchBar extends ElementBase {
  #branch: DocumentBranch | null = null;
  #parts: Parts | null = null;
  readonly #inputId = uniqueId("molat-branch-input");
  readonly #errorId = uniqueId("molat-branch-error");
  /** What is asked of the backend now. An answer that comes after `branch` changed is not this branch's. */
  #running: object | null = null;

  get branch(): DocumentBranch | null {
    return this.#branch;
  }

  set branch(branch: DocumentBranch | null) {
    if (branch === this.#branch) return;
    this.#branch = branch;
    this.#running = null;
    if (this.#parts) this.#show(this.#parts);
  }

  connectedCallback(): void {
    trackInput();
    this.#parts ??= this.#build();
    adoptEarlyProperties(this, ["branch"]);
    this.#show(this.#parts);
  }

  get #task(): Task | null {
    const branch = this.#branch;
    if (!branch) return null;
    if (branch.name === branch.into) return branch.start ? "start" : null;
    return branch.propose ? "propose" : null;
  }

  /** Shows `branch` as new: no question open, nothing proposed. */
  #show(parts: Parts): void {
    const { name, popover, trigger, heading, explanation, label, input, link, status } = parts;
    const branch = this.#branch;
    const task = this.#task;
    this.hidden = branch === null;
    popover.open = false;
    status.textContent = "";
    link.hidden = true;
    name.textContent = branch ? shownName(branch.name) : "";
    name.title = branch?.name ?? "";
    trigger.hidden = task === null;
    this.#showError(null);
    this.#showRunning(false);
    if (!branch || !task) return;
    const into = shownName(branch.into);
    const isStart = task === "start";
    trigger.textContent = isStart ? "Start a branch" : "Propose changes";
    heading.textContent = isStart ? "Start a branch" : "Propose changes";
    explanation.textContent = isStart ? `Your changes are saved there, and ${into} stays as it is. A branch that exists already is opened.` : `This saves the document and asks to take the changes into ${into}.`;
    label.textContent = isStart ? "Branch name" : "Title";
    input.maxLength = longestInput[task];
    input.value = isStart ? (branch.suggestedName ?? "") : "";
  }

  #build(): Parts {
    setMarkup(
      this,
      `<div class="molat-branch-bar" role="group" aria-label="Branch">
        <span class="molat-branch-name">${branchIcon}<span class="molat-visually-hidden">Branch: </span><span data-slot="name"></span></span>
        <ui-popover>
          <ui-popover-trigger><button type="button" class="molat-button molat-branch-trigger">Start a branch</button></ui-popover-trigger>
          <ui-popover-content class="molat-popup molat-branch-content" side="bottom" align="start" side-offset="6" collision-padding="8" hidden>
            <ui-popover-title class="molat-branch-title"></ui-popover-title>
            <ui-popover-description class="molat-branch-explanation"></ui-popover-description>
            <form novalidate>
              <label class="molat-branch-label" for="${this.#inputId}"></label>
              <input class="molat-branch-input" id="${this.#inputId}" type="text" autocomplete="off" />
              <p class="molat-branch-error" id="${this.#errorId}" role="alert"></p>
              <div class="molat-branch-actions">
                <ui-popover-close><button type="button" class="molat-button">Cancel</button></ui-popover-close>
                <button type="submit" class="molat-button molat-branch-submit"></button>
              </div>
            </form>
          </ui-popover-content>
        </ui-popover>
        <a class="molat-branch-link" target="_blank" rel="noopener noreferrer" hidden></a>
        <span class="molat-visually-hidden" role="status"></span>
      </div>`,
    );
    const find = <E extends HTMLElement>(selector: string): E => this.querySelector<E>(selector)!;
    const parts: Parts = {
      name: find('[data-slot="name"]'),
      popover: find("ui-popover"),
      trigger: find(".molat-branch-trigger"),
      content: find("ui-popover-content"),
      heading: find("ui-popover-title"),
      explanation: find("ui-popover-description"),
      label: find("label"),
      input: find("input"),
      error: find(".molat-branch-error"),
      submit: find(".molat-branch-submit"),
      link: find("a"),
      status: find('[role="status"]'),
    };
    find("form").addEventListener("submit", (event) => {
      event.preventDefault();
      void this.#submit();
    });
    parts.input.addEventListener("input", () => this.#showError(null));
    parts.popover.addEventListener("openchange", () => markInstant(parts.content));
    return parts;
  }

  async #submit(): Promise<void> {
    const parts = this.#parts!;
    const branch = this.#branch;
    const task = this.#task;
    if (this.#running || !branch || !task) return;
    const typed = parts.input.value.trim();
    // Branch names have no spaces, and people type them.
    const text = task === "start" ? typed.replace(/\s+/g, "-") : typed;
    const problem = text === "" ? (task === "start" ? "Enter a name for the branch." : "Enter a title for your changes.") : task === "start" && text === branch.into ? `Others read ${shownName(text)}. Enter another name.` : null;
    if (problem) {
      this.#showError(problem);
      parts.input.focus();
      return;
    }
    const running = (this.#running = {});
    this.#showError(null);
    this.#showRunning(true);
    try {
      if (task === "start") {
        await branch.start!(text);
        // The page moves the document on: it sets another branch, or loads again.
        if (running === this.#running) parts.popover.open = false;
      } else {
        const proposed = await branch.propose!(text);
        if (running === this.#running) this.#showProposed(proposed);
      }
    } catch (error) {
      if (running !== this.#running) return;
      const failure = failureText(task, error, shownName(branch.into));
      this.#showError(failure);
      // Closed meanwhile: it is still said, and read again when the question is opened.
      if (!parts.popover.open) parts.status.textContent = failure;
    } finally {
      if (running === this.#running) {
        this.#running = null;
        this.#showRunning(false);
      }
    }
  }

  /** The link takes the button's place, and its focus when the person is still at the question. */
  #showProposed({ number, url, isNew }: ProposedChanges): void {
    const { popover, content, trigger, link, status } = this.#parts!;
    if (!Number.isSafeInteger(number) || !/^https:/i.test(url) || !isSafeLinkUrl(url)) throw new TypeError("the pull request has no https address");
    const active = (this.getRootNode() as Document | ShadowRoot).activeElement;
    const hadFocus = active !== null && (content.contains(active) || active === trigger);
    link.href = url;
    link.textContent = `Pull request #${number}`;
    link.hidden = false;
    status.textContent = isNew ? `Pull request #${number} is open.` : `Pull request #${number} was open already, and has your changes.`;
    markInstant(content);
    content.setAttribute("final-focus", "none");
    popover.api.close();
    content.removeAttribute("final-focus");
    trigger.hidden = true;
    if (hadFocus) link.focus();
  }

  #showRunning(isRunning: boolean): void {
    const { submit, input } = this.#parts!;
    const isStart = this.#task === "start";
    submit.textContent = isRunning ? (isStart ? "Starting…" : "Proposing…") : isStart ? "Start branch" : "Propose";
    // Not `disabled`, which would drop the focus.
    submit.setAttribute("aria-disabled", String(isRunning));
    input.readOnly = isRunning;
  }

  #showError(message: string | null): void {
    const { input, error } = this.#parts!;
    if (message === null) {
      input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-describedby");
    } else {
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", this.#errorId);
    }
    error.textContent = message ?? "";
  }
}

define("molat-branch-bar", MolatBranchBar);

declare global {
  interface HTMLElementTagNameMap {
    "molat-branch-bar": MolatBranchBar;
  }
}
