import type { CommentAnchor, CommentStore, CommentThread } from "@molat/backend";
import { mapPoint, textBlocks, type Doc, type EditorChange, type EditorController, type Operation, type Point, type Selection } from "@molat/engine";
import "@ui-sdk/web/popover";
import { authorLabel, textElement, timeElement } from "./comment-view.ts";
import { commentThreadsAt, quoteSelection, threadSelection } from "./comment-text.ts";
import { describeStoreError, documentThreads, stopStylingResolvedThreads, styleResolvedThreads, type DocumentThreads } from "./comment-threads.ts";
import { isRangeSelection } from "./doc-reading.ts";
import { COMMENTS_CHANGE_EVENT, define, EditorElement, setMarkup } from "./editor-element.ts";
import { isPointerDown, markInstant } from "./input-modality.ts";
import { selectionAnchor } from "./selection-anchor.ts";
import { focusText, textBoxOf } from "./shown-views.ts";

type PopoverElement = HTMLElement & {
  open: boolean;
  api: { open(options?: { anchor?: unknown }): Promise<unknown>; close(): boolean };
};

/** A thread id the engine accepts, for asking whether the selection could be commented on before a thread exists. */
const PLACEHOLDER_THREAD = "new-thread";

/** What the popover shows: a form for a new thread on the selected words, or the threads at the caret. */
type Shown = Composing | { readonly kind: "threads"; readonly caretKey: string };

/**
 * A new thread being written. `selection` follows the words through every edit made meanwhile, by anyone,
 * so the mark lands on the words the comment was written for; null once they are gone.
 */
interface Composing {
  readonly kind: "compose";
  selection: Selection | null;
  readonly anchor: CommentAnchor;
  /** The selection runs from its head back to its anchor. */
  readonly isBackward: boolean;
}

/** A new thread being written. It outlives the popover closing, so words typed are never lost; `created` is set once the store has the thread. */
interface Draft {
  readonly key: string;
  created: CommentThread | null;
}

/** One thread in the popover: its comments, and the reply box that belongs to it. */
interface ThreadSection {
  readonly id: string;
  readonly root: HTMLElement;
  readonly list: HTMLElement;
  readonly loading: HTMLElement;
  readonly input: HTMLTextAreaElement;
  readonly error: HTMLElement;
  readonly submit: HTMLButtonElement;
  readonly resolve: HTMLButtonElement;
  /** Null until it is read, or when it couldn't be. */
  thread: CommentThread | null;
  isBusy: boolean;
}

const threadMarkup = `
  <section class="molat-comment-thread">
    <ol class="molat-comment-list"></ol>
    <p class="molat-comment-loading" role="status">Loading comments…</p>
    <form class="molat-comment-form" novalidate>
      <textarea class="molat-comment-input" aria-label="Reply" placeholder="Reply" rows="2"></textarea>
      <p class="molat-comment-error" hidden></p>
      <div class="molat-comment-actions">
        <button type="submit" class="molat-comment-button" data-primary>Reply</button>
        <button type="button" class="molat-comment-button" data-action="resolve" hidden>Resolve</button>
      </div>
    </form>
  </section>
`;

const messages = {
  emptyComment: "Write a comment first.",
  emptyReply: "Write a reply first.",
  threadGone: "This comment thread no longer exists.",
  notAnchored: "The comment is saved, but the words it belongs to changed. It is listed in the comments panel.",
};

/**
 * `<molat-comment-popover>`: comments on the text. Give it the document's `CommentStore` and `documentId`
 * (and a `controller`). It opens beside the commented words when the caret or a click lands in them, showing
 * the thread with a reply box and Resolve; `compose()` opens it on the selected words to start a thread.
 * Toolbars and bubble menus show a Comment button once it has a store; Mod+Alt+M in the text box calls `start()`.
 */
export class MolatCommentPopover extends EditorElement {
  protected static override readonly earlyProperties = ["controller", "store", "documentId"];

  #store: CommentStore | null = null;
  #documentId: string | null = null;
  #source: { readonly list: DocumentThreads; readonly stop: () => void } | null = null;
  #shown: Shown | null = null;
  /** The newest form for a new thread, kept following edits until its mark is on, even after the popover closed. */
  #composing: Composing | null = null;
  #draft: Draft | null = null;
  /** The threads at the caret the person dismissed the popover over, so it stays closed until the caret moves to other text. */
  #dismissedFor: string | null = null;
  /** The text the popover sits beside; null for the selection. */
  #target: Selection | null = null;
  /** The newest request for threads; an answer to an older one is dropped. */
  #request = 0;
  /** The threads being read; null when none are. */
  #loading: readonly string[] | null = null;
  #isCreating = false;
  #events: AbortController | null = null;
  readonly #sections = new Map<string, ThreadSection>();

  readonly #anchor = selectionAnchor(
    () => this.controller,
    () => this.#target,
  );
  // Held from the start: without top-layer support ui-sdk moves open content to <body>.
  #parts!: {
    popover: PopoverElement;
    content: HTMLElement;
    compose: HTMLFormElement;
    composeInput: HTMLTextAreaElement;
    composeError: HTMLElement;
    composeSubmit: HTMLButtonElement;
    threads: HTMLElement;
    loadError: HTMLElement;
  };

  /** Where threads are read and written. Without one, the popover and the buttons that open it stay away. */
  get store(): CommentStore | null {
    return this.#store;
  }

  set store(store: CommentStore | null) {
    if (store === this.#store) return;
    this.#store = store;
    this.#sourceChanged();
  }

  /** The document the threads belong to. */
  get documentId(): string | null {
    return this.#documentId;
  }

  set documentId(documentId: string | null) {
    if (documentId === this.#documentId) return;
    this.#documentId = documentId;
    this.#sourceChanged();
  }

  /** Whether comments are set up: a controller, a store and a document id. */
  get isAvailable(): boolean {
    return this.controller !== null && this.#store !== null && this.#documentId !== null;
  }

  /** Whether the popover is open. */
  get isOpen(): boolean {
    return this.#parts?.popover.open ?? false;
  }

  /** Whether the popover is open on a new comment. */
  get isComposing(): boolean {
    return this.isOpen && this.#shown?.kind === "compose";
  }

  /**
   * What Mod+Alt+M and the Comment button do: over selected words, start a thread; with the caret in
   * commented text, open its thread with focus in the reply box. Returns false when there is nothing to do.
   */
  start(): boolean {
    const controller = this.controller;
    if (!controller || !this.#parts || !this.isAvailable) return false;
    if (this.#canCompose(controller)) return this.compose();
    const ids = this.#threadsAtCaret(controller);
    if (ids.length === 0) return false;
    this.#dismissedFor = null;
    void this.#showThreads(controller, ids, true);
    return true;
  }

  /** Opens a form for a new thread on the selected words. Returns false when the selection can't be commented on. */
  compose(): boolean {
    const controller = this.controller;
    if (!controller || !this.#parts || !this.isAvailable || !this.#canCompose(controller)) return false;
    const selection = controller.selection;
    const anchor = quoteSelection(controller.doc, selection);
    if (!anchor) return false;
    const { composeInput, composeError } = this.#parts;
    // Asking again for the same words keeps what was typed; other words start a new comment.
    const key = JSON.stringify(selection);
    if (this.#draft?.key !== key) {
      this.#draft = { key, created: null };
      composeInput.value = "";
    }
    this.#showError(composeError, null);
    this.#cancelLoad();
    const composing: Composing = { kind: "compose", selection, anchor, isBackward: isBackwardSelection(controller.doc, selection) };
    this.#shown = composing;
    this.#composing = composing;
    this.#target = selection;
    this.#showView("compose");
    this.#open(true);
    return true;
  }

  protected build(): void {
    setMarkup(this, `
      <ui-popover class="molat-comment-popover">
        <ui-popover-content class="molat-popup molat-comment-popover-content" aria-label="Comments"
          side="bottom" side-offset="8" collision-padding="8" initial-focus="none" final-focus="none">
          <form class="molat-comment-form" data-compose novalidate hidden>
            <textarea class="molat-comment-input" aria-label="Comment" placeholder="Add a comment" rows="3"></textarea>
            <p class="molat-comment-error" hidden></p>
            <div class="molat-comment-actions">
              <button type="submit" class="molat-comment-button" data-primary>Comment</button>
            </div>
          </form>
          <p class="molat-comment-error" data-load tabindex="-1" hidden></p>
          <div class="molat-comment-threads"></div>
        </ui-popover-content>
      </ui-popover>
    `);
    const compose = this.querySelector<HTMLFormElement>("form[data-compose]")!;
    this.#parts = {
      popover: this.querySelector("ui-popover")!,
      content: this.querySelector("ui-popover-content")!,
      compose,
      composeInput: compose.querySelector("textarea")!,
      composeError: compose.querySelector(".molat-comment-error")!,
      composeSubmit: compose.querySelector("button[type=submit]")!,
      threads: this.querySelector(".molat-comment-threads")!,
      loadError: this.querySelector(".molat-comment-error[data-load]")!,
    };
    const { popover, content, threads } = this.#parts;

    compose.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.#create();
    });
    threads.addEventListener("submit", (event) => {
      event.preventDefault();
      const section = this.#sectionOf(event.target);
      if (section) void this.#reply(section);
    });
    threads.addEventListener("click", (event) => {
      if (!(event.target as Element).closest('button[data-action="resolve"]')) return;
      const section = this.#sectionOf(event.target);
      if (section) void this.#toggleResolved(section);
    });
    // Typing again clears the last failure, and Mod+Enter sends.
    content.addEventListener("input", (event) => {
      const form = (event.target as Element).closest("form");
      form?.querySelector<HTMLElement>(".molat-comment-error")?.toggleAttribute("hidden", true);
    });
    content.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.isComposing || !(event.target as Element).matches("textarea")) return;
      event.preventDefault();
      (event.target as Element).closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    popover.addEventListener("openchange", (event) => {
      const { value, reason } = (event as CustomEvent).detail;
      if (value || reason === "imperative") return;
      // Dismissed: Escape, a press outside, or focus leaving.
      markInstant(content);
      // Threads still being read don't open it again.
      this.#cancelLoad();
      if (this.#shown?.kind === "threads") this.#dismissedFor = this.#shown.caretKey;
      this.#shown = null;
      if (reason === "escape-key" && this.controller) focusText(this.controller);
    });
  }

  protected update(controller: EditorController, change?: EditorChange): void {
    this.#listen();
    if (change?.docChanged) this.#followEdits(change);
    if (change) this.#place(controller, change.docChanged ? "typing" : "selection");
  }

  /** Moves the words a new comment is being written for along with an edit made meanwhile. */
  #followEdits(change: EditorChange): void {
    const composing = this.#composing;
    if (!composing?.selection) return;
    let selection: Selection | null = composing.selection;
    for (const op of change.transaction.ops) {
      selection = mapWords(selection, composing.isBackward, op);
      if (!selection) break;
    }
    if (selection === composing.selection) return;
    composing.selection = selection;
    if (this.#shown !== composing) return;
    this.#target = selection;
    // The form stays beside the words, wherever they moved to.
    if (selection && this.#parts?.popover.open) void this.#parts.popover.api.open({ anchor: this.#anchor });
  }

  protected override release(): void {
    this.#events?.abort();
    this.#events = null;
    this.#detachSource();
    if (this.#parts?.popover.open) this.#close();
  }

  #sourceChanged(): void {
    this.#detachSource();
    if (this.#parts && !this.isAvailable && this.isOpen) this.#close();
    if (this.#events) this.#attachSource();
    if (this.isConnected) this.getRootNode().dispatchEvent(new CustomEvent(COMMENTS_CHANGE_EVENT));
  }

  #attachSource(): void {
    const store = this.#store;
    const documentId = this.#documentId;
    if (!store || documentId === null || this.#source) return;
    const list = documentThreads(store, documentId);
    const stop = list.subscribe(() => styleResolvedThreads(this, list));
    this.#source = { list, stop };
    void list.load();
    styleResolvedThreads(this, list);
  }

  #detachSource(): void {
    if (this.#source) stopStylingResolvedThreads(this, this.#source.list);
    this.#source?.stop();
    this.#source = null;
  }

  /** Starts watching the page: a Tab from the text into an open thread, and a click in the text. Once per controller. */
  #listen(): void {
    if (this.#events) return;
    const events = new AbortController();
    this.#events = events;
    const { signal } = events;
    this.#attachSource();
    // Capturing, so this runs after the input tracker's own listeners on the same events.
    this.ownerDocument.addEventListener(
      "keydown",
      (event) => {
        const controller = this.controller;
        if (event.key !== "Tab" || event.shiftKey || event.defaultPrevented || !controller || !this.isOpen || this.#shown?.kind !== "threads") return;
        if (event.target !== textBoxOf(controller)) return;
        const input = this.#parts.threads.querySelector("textarea");
        if (!input) return;
        // Not the text box's own Tab: the view would act on it too.
        event.preventDefault();
        event.stopPropagation();
        input.focus();
      },
      { capture: true, signal },
    );
    this.ownerDocument.addEventListener(
      "pointerup",
      (event) => {
        const controller = this.controller;
        const textBox = controller ? textBoxOf(controller) : null;
        if (controller && textBox?.contains(event.target as Node)) this.#place(controller, "pointer");
      },
      { capture: true, signal },
    );
  }

  /** Opens for the threads at the caret, or closes, after the selection moved, text was typed, or the pointer was released in the text. */
  #place(controller: EditorController, cause: "selection" | "typing" | "pointer"): void {
    if (!this.#parts || !this.isAvailable || this.#shown?.kind === "compose") return;
    const ids = this.#threadsAtCaret(controller);
    if (ids.length === 0) {
      this.#dismissedFor = null;
      this.#closeThreads();
      return;
    }
    const key = ids.join(" ");
    const isShown = this.isOpen && this.#shown?.kind === "threads" && this.#shown.caretKey === key;
    // Typing inside commented words never opens the popover; it closes it once the caret is in other threads.
    if (cause === "typing") {
      if (!isShown) this.#closeThreads();
      return;
    }
    // A click in the text asks again, also after the popover was dismissed.
    if (cause === "pointer") this.#dismissedFor = null;
    if (this.#dismissedFor === key) return;
    this.#dismissedFor = null;
    // A drag that is still making the selection ends first.
    if (isPointerDown() || isShown) return;
    void this.#showThreads(controller, ids, false);
  }

  #threadsAtCaret(controller: EditorController): string[] {
    const selection = controller.selection;
    if (selection.kind !== "text" || isRangeSelection(selection)) return [];
    return commentThreadsAt(controller.doc, selection.head);
  }

  #canCompose(controller: EditorController): boolean {
    return controller.can("addComment", { thread: PLACEHOLDER_THREAD });
  }

  /**
   * Reads the threads and shows them beside their text. `isFocused`: the person asked for them, so the popover opens
   * and takes the focus before they are read, and what is typed meanwhile is already in the reply box. Otherwise it
   * opens once they are read. A thread the store doesn't have is left out, unless a reply to it was typed.
   */
  async #showThreads(controller: EditorController, ids: readonly string[], isFocused: boolean): Promise<void> {
    const store = this.#store;
    const documentId = this.#documentId;
    if (!store || documentId === null || !this.#parts) return;
    this.#cancelLoad();
    const request = this.#request;
    const caretKey = ids.join(" ");
    this.#loading = ids;
    if (isFocused) {
      // The first thread takes the reply; another one is shown already when it was read before.
      const sections = ids.filter((id, index) => index === 0 || this.#sections.get(id)?.thread).map((id) => this.#sectionFor(id));
      for (const section of sections) {
        this.#showError(section.error, null);
        section.loading.hidden = section.thread !== null;
      }
      this.#showSections(controller, sections, caretKey, null);
      this.#open(true);
    }
    const found = await Promise.all(ids.map(async (id) => ({ id, ...(await readThread(store, documentId, id)) })));
    // The caret moved on, the popover was dismissed, or it was asked for again: this answer is old.
    if (request !== this.#request || this.controller !== controller || this.#shown?.kind === "compose") return;
    this.#loading = null;
    if (this.#threadsAtCaret(controller).join(" ") !== caretKey) return;
    const list = documentThreads(store, documentId);
    for (const { thread } of found) if (thread) list.change(thread);
    const hadFocus = this.#hasFocus();
    const sections: ThreadSection[] = [];
    let unread: string | null = null;
    for (const { id, thread, error } of found) {
      const section = thread ? this.#sectionFor(id) : this.#sections.get(id);
      if (section && thread) {
        section.thread = thread;
        this.#renderThread(section);
        sections.push(section);
      } else if (section && (section.input.value !== "" || (error !== null && section.root.isConnected && hadFocus))) {
        // What was typed is never taken away, and a box being typed in stays: Reply tries again.
        section.loading.hidden = true;
        this.#showError(section.error, error ?? messages.threadGone);
        sections.push(section);
      } else {
        unread ??= error ?? (isFocused ? messages.threadGone : null);
      }
    }
    if (sections.length === 0 && unread === null) {
      this.#closeThreads();
      return;
    }
    this.#showSections(controller, sections, caretKey, unread);
    if (!this.isOpen) this.#open(false);
    // The box that had the focus is gone (its thread doesn't exist): the focus stays in the popover.
    else if (hadFocus && !this.#hasFocus()) this.#focusFirst();
  }

  /** Shows these threads' sections, and `unread`, why a thread without a section can't be shown. */
  #showSections(controller: EditorController, sections: readonly ThreadSection[], caretKey: string, unread: string | null): void {
    const { threads: container, loadError } = this.#parts;
    // A reply that wasn't sent stays with its thread, hidden, until it is sent.
    for (const [id, section] of this.#sections) {
      if (sections.includes(section)) continue;
      section.root.remove();
      if (section.input.value === "") this.#sections.delete(id);
    }
    // Only a section out of place is moved: moving the box being typed in would end the typing.
    sections.forEach((section, index) => {
      if (container.children[index] !== section.root) container.insertBefore(section.root, container.children[index] ?? null);
      section.input.toggleAttribute("data-autofocus", index === 0);
    });
    this.#showError(loadError, unread);
    // With no reply box to go to, the message takes the focus: what the person types next must not land in the text.
    loadError.toggleAttribute("data-autofocus", sections.length === 0);
    this.#shown = { kind: "threads", caretKey };
    this.#target = sections[0] ? threadSelection(controller.doc, sections[0].id) : null;
    this.#showView("threads");
  }

  /** Whether the focus is in the popover. */
  #hasFocus(): boolean {
    const { content } = this.#parts;
    return content.contains((content.getRootNode() as Document | ShadowRoot).activeElement);
  }

  #focusFirst(): void {
    // The popover may not be beside its text yet: focusing it must not scroll the page there.
    this.#parts.content.querySelector<HTMLElement>("[data-autofocus]")?.focus({ preventScroll: true });
  }

  /** Drops the answer of the threads being read. */
  #cancelLoad(): void {
    this.#request++;
    this.#loading = null;
  }

  #showView(view: "compose" | "threads"): void {
    const { compose, threads, loadError, content, composeInput } = this.#parts;
    compose.hidden = view !== "compose";
    threads.hidden = view !== "threads";
    if (view === "compose") {
      loadError.hidden = true;
      loadError.removeAttribute("data-autofocus");
    }
    content.dataset["view"] = view;
    composeInput.toggleAttribute("data-autofocus", view === "compose");
  }

  /** Opens beside the text, or moves there when open. `isFocused`: focus goes into the box (the person asked for it), else it stays in the text. */
  #open(isFocused: boolean): void {
    const { popover, content } = this.#parts;
    const wasOpen = popover.open;
    content.setAttribute("initial-focus", isFocused ? "[data-autofocus]" : "none");
    // Opened by an arrow key or a shortcut: no entrance animation.
    if (!wasOpen) markInstant(content);
    void popover.api.open({ anchor: this.#anchor });
    // The popover would move the focus a frame later, and only when it wasn't open: keys pressed until then would go to the text.
    if (isFocused) this.#focusFirst();
  }

  #close(): void {
    const { popover, content } = this.#parts;
    this.#cancelLoad();
    this.#shown = null;
    if (!popover.open) return;
    markInstant(content);
    popover.api.close();
  }

  /** Closes the thread view (and only that: a new comment being written stays). */
  #closeThreads(): void {
    if (this.#shown?.kind !== "compose") this.#close();
  }

  #sectionFor(id: string): ThreadSection {
    let section = this.#sections.get(id);
    if (!section) {
      const template = this.ownerDocument.createElement("template");
      template.innerHTML = threadMarkup;
      const root = template.content.firstElementChild as HTMLElement;
      root.dataset["thread"] = id;
      section = {
        id,
        root,
        list: root.querySelector("ol")!,
        loading: root.querySelector(".molat-comment-loading")!,
        input: root.querySelector("textarea")!,
        error: root.querySelector(".molat-comment-error")!,
        submit: root.querySelector("button[type=submit]")!,
        resolve: root.querySelector('button[data-action="resolve"]')!,
        thread: null,
        isBusy: false,
      };
      this.#sections.set(id, section);
    }
    return section;
  }

  #sectionOf(target: EventTarget | null): ThreadSection | undefined {
    const id = (target as Element | null)?.closest<HTMLElement>("[data-thread]")?.dataset["thread"];
    return id === undefined ? undefined : this.#sections.get(id);
  }

  #renderThread(section: ThreadSection): void {
    const { thread } = section;
    if (!thread) return;
    section.loading.hidden = true;
    section.resolve.hidden = false;
    const doc = this.ownerDocument;
    section.list.replaceChildren(
      ...thread.comments.map((comment) => {
        const item = doc.createElement("li");
        item.className = "molat-comment";
        const head = doc.createElement("div");
        head.className = "molat-comment-head";
        head.append(textElement(doc, "span", "molat-comment-author", authorLabel(comment.author)));
        const time = timeElement(doc, comment.createdAt);
        if (time) head.append(time);
        item.append(head, textElement(doc, "p", "molat-comment-body", comment.body));
        return item;
      }),
    );
    section.root.toggleAttribute("data-resolved", thread.isResolved);
    section.resolve.textContent = thread.isResolved ? "Reopen" : "Resolve";
  }

  /** Sends the first comment of a new thread, then puts the thread's mark on the words. Nothing is cleared until both are done. */
  async #create(): Promise<void> {
    const controller = this.controller;
    const store = this.#store;
    const documentId = this.#documentId;
    const shown = this.#shown;
    const draft = this.#draft;
    if (shown?.kind !== "compose" || !controller || !store || documentId === null || !draft || this.#isCreating) return;
    const { composeInput, composeError, composeSubmit } = this.#parts;
    const body = composeInput.value.trim();
    if (draft.created === null && body === "") {
      this.#showError(composeError, messages.emptyComment);
      return;
    }
    this.#showError(composeError, null);
    this.#isCreating = true;
    composeSubmit.disabled = true;
    try {
      // Once the store has the thread, a retry only puts the mark on the words: no second thread.
      if (draft.created === null) draft.created = await store.create(documentId, shown.anchor, body);
      const created = draft.created;
      documentThreads(store, documentId).change(created);
      // The person may have dismissed the form or moved on while the store worked: then the mark goes on
      // quietly, and the caret and focus stay where they are now.
      const isStillHere = this.#shown === shown;
      // The words must still be the ones that were quoted; otherwise the thread stays unmarked (listed as detached in the panel).
      const words = shown.selection;
      const isSame = words !== null && quoteSelection(controller.doc, words)?.quote === shown.anchor.quote;
      if (!words || !isSame || !this.#markWords(controller, words, created.id, !isStillHere)) {
        if (isStillHere) this.#showError(composeError, messages.notAnchored);
        else this.#draft = null;
        return;
      }
      this.#composing = null;
      this.#draft = null;
      if (!isStillHere) return;
      composeInput.value = "";
      this.#close();
      focusText(controller);
    } catch (error) {
      this.#showError(composeError, describeStoreError(error));
    } finally {
      this.#isCreating = false;
      composeSubmit.disabled = false;
    }
  }

  /** Puts the thread's mark on the words the comment was written for. */
  #markWords(controller: EditorController, selection: Selection, thread: string, keepCaret: boolean): boolean {
    const before = controller.selection;
    const selected = controller.apply({ ops: [], actor: controller.actor, selectionBefore: before, selectionAfter: selection, addToHistory: false });
    const isMarked = selected.ok && controller.run("addComment", { thread }).ok;
    if (keepCaret) controller.apply({ ops: [], actor: controller.actor, selectionBefore: controller.selection, selectionAfter: before, addToHistory: false });
    return isMarked;
  }

  async #reply(section: ThreadSection): Promise<void> {
    const store = this.#store;
    const documentId = this.#documentId;
    if (!store || documentId === null || section.isBusy) return;
    const typed = section.input.value;
    const body = typed.trim();
    if (body === "") {
      this.#showError(section.error, messages.emptyReply);
      return;
    }
    this.#showError(section.error, null);
    this.#setBusy(section, true);
    try {
      if (!section.thread) {
        // Sent before the thread was read, or after that failed: only a thread of this document takes a reply.
        const { thread, error } = await readThread(store, documentId, section.id);
        if (!thread) {
          this.#showError(section.error, error ?? messages.threadGone);
          return;
        }
        section.thread ??= thread;
      }
      const comment = await store.reply(section.id, body);
      if (!section.thread.comments.some((existing) => existing.id === comment.id)) {
        section.thread = { ...section.thread, comments: [...section.thread.comments, comment] };
      }
      // A read that failed meanwhile no longer matters.
      this.#showError(section.error, null);
      // Words typed while it was sent stay.
      const { value } = section.input;
      section.input.value = value.startsWith(typed) ? value.slice(typed.length) : value;
      this.#renderThread(section);
      this.#publish(section.thread);
      this.#loadAgain();
    } catch (error) {
      // What was typed stays in the box.
      this.#showError(section.error, describeStoreError(error));
    } finally {
      this.#setBusy(section, false);
    }
  }

  async #toggleResolved(section: ThreadSection): Promise<void> {
    const store = this.#store;
    if (!store || section.isBusy || !section.thread) return;
    const isResolved = !section.thread.isResolved;
    this.#showError(section.error, null);
    this.#setBusy(section, true);
    try {
      await store.resolve(section.id, isResolved);
      section.thread = { ...section.thread, isResolved };
      this.#renderThread(section);
      this.#publish(section.thread);
      // Resolved: the thread is done with, so the popover closes and the person is back in the text.
      if (isResolved && this.controller) {
        if (this.#shown?.kind === "threads") this.#dismissedFor = this.#shown.caretKey;
        this.#close();
        focusText(this.controller);
      } else {
        this.#loadAgain();
      }
    } catch (error) {
      this.#showError(section.error, describeStoreError(error));
    } finally {
      this.#setBusy(section, false);
    }
  }

  /** After a write: an answer still on its way may be from before it, so the threads are read again. */
  #loadAgain(): void {
    if (this.#loading && this.controller && this.#shown?.kind === "threads") void this.#showThreads(this.controller, this.#loading, false);
  }

  #publish(thread: CommentThread): void {
    if (this.#source) this.#source.list.change(thread);
  }

  #setBusy(section: ThreadSection, isBusy: boolean): void {
    section.isBusy = isBusy;
    section.submit.disabled = isBusy;
    section.resolve.disabled = isBusy;
  }

  #showError(element: HTMLElement, message: string | null): void {
    element.hidden = message === null;
    element.textContent = message ?? "";
  }
}

define("molat-comment-popover", MolatCommentPopover);

declare global {
  interface HTMLElementTagNameMap {
    "molat-comment-popover": MolatCommentPopover;
  }
}

/** Reads one thread. Another document's thread isn't this document's: no thread. Never rejects: a failure is in `error`, in words for the person. */
async function readThread(store: CommentStore, documentId: string, id: string): Promise<{ thread: CommentThread | null; error: string | null }> {
  try {
    const thread = await store.get(id);
    return { thread: thread?.documentId === documentId ? thread : null, error: null };
  } catch (error) {
    return { thread: null, error: describeStoreError(error) };
  }
}

/** Whether a text selection's head comes before its anchor in the document. */
function isBackwardSelection(doc: Doc, selection: Selection): boolean {
  if (selection.kind !== "text") return false;
  const { anchor, head } = selection;
  if (anchor.blockId === head.blockId) return head.offset < anchor.offset;
  for (const block of textBlocks(doc)) {
    if (block.id === head.blockId) return true;
    if (block.id === anchor.blockId) return false;
  }
  return false;
}

/** Maps the words a comment is for through one edit. Text typed right before or right after the words stays outside them. */
function mapWords(selection: Selection, isBackward: boolean, op: Operation): Selection | null {
  if (selection.kind !== "text") return null;
  const [from, to] = isBackward ? [selection.head, selection.anchor] : [selection.anchor, selection.head];
  const start = mapPoint(from, { op }, 1);
  let end = mapPoint(to, { op }, -1);
  if (!start || !end) return null;
  if (start === from && end === to) return selection;
  // Words removed and something typed in their place: nothing is left between the ends.
  if (end.blockId === start.blockId && end.offset < start.offset) end = start;
  const [anchor, head]: [Point, Point] = isBackward ? [end, start] : [start, end];
  return { kind: "text", anchor, head };
}
