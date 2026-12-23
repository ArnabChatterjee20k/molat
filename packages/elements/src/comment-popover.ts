import { isBackendError, type CommentAnchor, type CommentStore, type CommentThread } from "@molat/backend";
import { findCommentThreads, mapPoint, textBlocks, type Doc, type EditorChange, type EditorController, type Operation, type Point, type Selection } from "@molat/engine";
import "@ui-sdk/web/popover";
import { commentAuthorName, type AuthorNames } from "@molat/view";
import { textElement, timeElement } from "./comment-view.ts";
import { commentThreadsAt, quoteSelection, threadSelection } from "./comment-text.ts";
import { describeStoreError, documentThreads, stopStylingResolvedThreads, styleResolvedThreads, type DocumentThreads } from "./comment-threads.ts";
import { isRangeSelection } from "./doc-reading.ts";
import { COMMENTS_CHANGE_EVENT, define, EditorElement, setMarkup } from "./editor-element.ts";
import { isPointerDown, markInstant } from "./input-modality.ts";
import { selectionAnchor } from "./selection-anchor.ts";
import { authorNamesOf, focusText, shownView, textBoxOf } from "./shown-views.ts";
import { canEdit, isReadOnly, runEdit } from "./read-only.ts";

type PopoverElement = HTMLElement & {
  open: boolean;
  api: { open(options?: { anchor?: unknown }): Promise<unknown>; close(): boolean };
};

/** A thread id the engine accepts, for asking whether the selection could be commented on before a thread exists. */
const PLACEHOLDER_THREAD = "new-thread";

/** What the popover is open for, from when it opens until it closes or shows something else: a new thread being written, or the threads at the caret. */
type Visit = Draft | { readonly kind: "threads"; readonly caretKey: string };

/**
 * A new thread being written, with its own form: words typed are never lost, also when the popover closes or
 * other words are commented on meanwhile. `selection` follows the words through every edit made meanwhile, by
 * anyone, so the mark lands on the words the comment was written for; null once they are gone.
 */
interface Draft {
  readonly kind: "compose";
  readonly root: HTMLFormElement;
  readonly input: HTMLTextAreaElement;
  readonly error: HTMLElement;
  readonly submit: HTMLButtonElement;
  readonly controller: EditorController;
  selection: Selection | null;
  anchor: CommentAnchor;
  /** The selection runs from its head back to its anchor. */
  readonly isBackward: boolean;
  /** Set once the store has the thread, with the text it was made from. */
  created: { readonly thread: CommentThread; readonly typed: string } | null;
  isBusy: boolean;
}

/** One thread in the popover: its comments, and the reply box that belongs to it. */
interface ThreadSection {
  readonly id: string;
  readonly root: HTMLElement;
  readonly list: HTMLElement;
  /** One line on the thread itself, over its box: that it is loading, why that failed, that its words are gone. */
  readonly status: HTMLElement;
  readonly input: HTMLTextAreaElement;
  readonly error: HTMLElement;
  readonly submit: HTMLButtonElement;
  readonly resolve: HTMLButtonElement;
  readonly remove: HTMLButtonElement;
  /** Shown in place of the thread once this person deleted it. */
  readonly deleted: { readonly root: HTMLElement; readonly text: HTMLElement; readonly undo: HTMLButtonElement };
  /** The words the thread was on when this person deleted it, following every edit since, for Undo; null while it isn't deleted. */
  deletedFrom: readonly Selection[] | null;
  /** The store's list had the thread. */
  isListed: boolean;
  /** This person's delete is on its way to the store. */
  isDeleting: boolean;
  /** Someone else deleted the thread: the store's list had it and no longer does. */
  isGone: boolean;
  /** Null until it is read, or when it couldn't be. */
  thread: CommentThread | null;
  /** What to say about reading it, until that succeeds. */
  loadStatus: string | null;
  /** The text no longer carries the thread. */
  isDetached: boolean;
  isBusy: boolean;
}

const threadMarkup = `
  <section class="molat-comment-thread">
    <ol class="molat-comment-list"></ol>
    <p class="molat-comment-status" role="status" hidden></p>
    <form class="molat-comment-form" novalidate>
      <textarea class="molat-comment-input" aria-label="Reply" placeholder="Reply" rows="2"></textarea>
      <p class="molat-comment-error" hidden></p>
      <div class="molat-comment-actions">
        <button type="submit" class="molat-comment-button" data-primary>Reply</button>
        <button type="button" class="molat-comment-button" data-action="resolve" hidden>Resolve</button>
        <button type="button" class="molat-comment-button" data-action="delete" hidden>Delete</button>
      </div>
    </form>
    <div class="molat-comment-deleted" hidden>
      <p role="status"></p>
      <button type="button" class="molat-comment-button" data-action="undo-delete">Undo</button>
    </div>
  </section>
`;

const draftMarkup = `
  <form class="molat-comment-form" data-compose novalidate>
    <textarea class="molat-comment-input" aria-label="Comment" placeholder="Add a comment" rows="3"></textarea>
    <p class="molat-comment-error" hidden></p>
    <div class="molat-comment-actions">
      <button type="submit" class="molat-comment-button" data-primary>Comment</button>
    </div>
  </form>
`;

const messages = {
  loading: "Loading comments…",
  wordsRemoved: "The commented words were removed from the text. You can still reply, or copy what you wrote.",
  readOnly: "The document is read-only now, so the comment wasn't added.",
  emptyComment: "Write a comment first.",
  emptyReply: "Write a reply first.",
  threadGone: "This comment thread no longer exists.",
  threadDeleted: "Comment thread deleted.",
  deleteReadOnly: "The document is read-only now, so the thread wasn't deleted.",
  deleteForbidden: "You don't have permission to delete this thread.",
  notAnchored: "The comment is saved, but its words couldn't be marked. Try again, or find it listed in the comments panel.",
};

/**
 * `<molat-comment-popover>`: comments on the text. Give it the document's `CommentStore` and `documentId`
 * (and a `controller`). It opens beside the commented words when the caret or a click lands in them, showing
 * the thread with a reply box, Resolve and, when the store can delete, Delete with an Undo; `compose()` opens it on the selected words to start a thread.
 * Toolbars and bubble menus show a Comment button once it has a store; Mod+Alt+M in the text box calls `start()`.
 */
export class MolatCommentPopover extends EditorElement {
  protected static override readonly earlyProperties = ["controller", "store", "documentId"];

  #store: CommentStore | null = null;
  /** What the authors shown were named with. */
  #names: AuthorNames | null = null;
  #documentId: string | null = null;
  #source: { readonly list: DocumentThreads; readonly stop: () => void } | null = null;
  #shown: Visit | null = null;
  /** New threads being written or on their way to the store. */
  readonly #drafts = new Set<Draft>();
  /** The threads at the caret the person dismissed the popover over, so it stays closed until the caret moves to other text. */
  #dismissedFor: string | null = null;
  /** The text the popover sits beside; null for the selection. */
  #target: Selection | null = null;
  /** The newest request for threads; an answer to an older one is dropped. */
  #request = 0;
  /** The threads being read; null when none are. */
  #loading: readonly string[] | null = null;
  /** The popover itself is moving the selection or a thread's mark: nothing opens or closes over it. */
  #isPlacing = false;
  /** Whether the form with the focus was in view when it was last looked at: a person who scrolled away from it stays there. */
  #isFormInView = false;
  /** The popover's size and that of what is in it, when it was last looked at. */
  #lastSize = "";
  /** The box an input method is composing in. */
  #composition: { readonly box: EventTarget | null; readonly ended: Promise<void>; readonly end: () => void } | null = null;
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
    // Asking again for the same words keeps what was typed; other words start a new comment.
    let draft = [...this.#drafts].find((kept) => kept.controller === controller && kept.selection !== null && isSameWords(kept.selection, selection));
    if (!draft) this.#drafts.add((draft = this.#draftFor(controller, selection, anchor)));
    else if (!draft.isBusy && !draft.created) draft.anchor = anchor;
    for (const other of this.#drafts) {
      if (other !== draft && !other.isBusy && (other.input.value === "" || other.selection === null)) this.#dropDraft(other);
    }
    const inPlace = this.#parts.content.querySelector("form[data-compose]");
    if (inPlace !== draft.root) {
      inPlace?.remove();
      this.#parts.loadError.before(draft.root);
    }
    this.#showError(draft.error, null);
    this.#cancelLoad();
    this.#shown = draft;
    this.#target = selection;
    this.#showView("compose");
    this.#open(true);
    return true;
  }

  /**
   * Opens one thread with the focus in its reply box, also when its words are gone from the text. It opens beside
   * the selection, so select the thread's words first. Returns false when comments aren't set up.
   */
  openThread(thread: string): boolean {
    const controller = this.controller;
    if (!controller || !this.#parts || !this.isAvailable) return false;
    this.#dismissedFor = null;
    void this.#showThreads(controller, [thread], true);
    return true;
  }

  protected build(): void {
    setMarkup(this, `
      <ui-popover class="molat-comment-popover">
        <ui-popover-content class="molat-popup molat-comment-popover-content" aria-label="Comments"
          side="bottom" side-offset="8" collision-padding="8" initial-focus="none" final-focus="none">
          <p class="molat-comment-error" data-load tabindex="-1" hidden></p>
          <div class="molat-comment-threads"></div>
        </ui-popover-content>
      </ui-popover>
    `);
    this.#parts = {
      popover: this.querySelector("ui-popover")!,
      content: this.querySelector("ui-popover-content")!,
      threads: this.querySelector(".molat-comment-threads")!,
      loadError: this.querySelector(".molat-comment-error[data-load]")!,
    };
    const { popover, content, threads } = this.#parts;

    content.addEventListener("submit", (event) => {
      event.preventDefault();
      const draft = [...this.#drafts].find(({ root }) => root === event.target);
      const section = this.#sectionOf(event.target);
      if (draft) void this.#create(draft);
      else if (section) void this.#reply(section);
    });
    threads.addEventListener("click", (event) => {
      const action = (event.target as Element).closest<HTMLElement>("button[data-action]")?.dataset["action"];
      const section = this.#sectionOf(event.target);
      if (!section) return;
      if (action === "resolve") void this.#toggleResolved(section);
      else if (action === "delete") void this.#delete(section);
      else if (action === "undo-delete") void this.#undoDelete(section);
    });
    content.addEventListener("compositionstart", (event) => {
      this.#composition?.end();
      let end!: () => void;
      const ended = new Promise<void>((resolve) => (end = resolve));
      this.#composition = { box: event.target, ended, end };
    });
    const endComposition = () => {
      this.#composition?.end();
      this.#composition = null;
    };
    content.addEventListener("compositionend", endComposition);
    content.addEventListener("focusout", endComposition);
    // The comments arriving above the box, or a phone's keyboard taking room, would push it out of view.
    if (typeof ResizeObserver !== "undefined") {
      const sizes = new ResizeObserver(() => {
        if (this.#isFormInView) this.#showFocusedForm();
        else this.#lookAtForm();
      });
      sizes.observe(content);
      sizes.observe(threads);
    }
    content.addEventListener("focusin", () => this.#lookAtForm());
    content.addEventListener("scroll", () => {
      // Scrolled by a change in size, not by the person: the observer above answers that.
      if (this.#lastSize === this.#size()) this.#lookAtForm();
    });
    // Typing again clears the last failure to send, and Mod+Enter sends.
    content.addEventListener("input", (event) => {
      const form = (event.target as Element).closest("form");
      form?.querySelector<HTMLElement>(".molat-comment-error")?.toggleAttribute("hidden", true);
    });
    content.addEventListener("keydown", (event) => {
      // The undo shortcut on "Comment thread deleted": the last thing done is what it takes back.
      if (event.key.toLowerCase() === "z" && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
        const section = this.#sectionOf(event.target);
        if (!section?.deletedFrom) return;
        event.preventDefault();
        void this.#undoDelete(section);
        return;
      }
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
    const names = authorNamesOf(controller);
    if (names !== this.#names) {
      this.#names = names;
      for (const section of this.#sections.values()) this.#renderComments(section);
    }
    if (change?.docChanged) this.#followEdits(change);
    if (change) this.#place(controller, change.docChanged ? "typing" : "selection");
  }

  /** Moves the words new comments are being written for, and those of deleted threads, along with an edit made meanwhile. */
  #followEdits(change: EditorChange): void {
    for (const section of this.#sections.values()) {
      if (!section.deletedFrom || section.deletedFrom.length === 0) continue;
      let words = section.deletedFrom;
      for (const op of change.transaction.ops) words = words.map((part) => mapWords(part, false, op)).filter((part) => part !== null);
      section.deletedFrom = words;
    }
    for (const draft of this.#drafts) {
      if (!draft.selection || draft.controller !== this.controller) continue;
      let selection: Selection | null = draft.selection;
      for (const op of change.transaction.ops) {
        selection = mapWords(selection, draft.isBackward, op);
        if (!selection) break;
      }
      if (selection === draft.selection) continue;
      draft.selection = selection;
      if (this.#shown === draft && selection) this.#moveTo(selection);
    }
  }

  /** Puts the popover beside these words. */
  #moveTo(words: Selection): void {
    this.#target = words;
    if (this.isOpen) void this.#parts.popover.api.open({ anchor: this.#anchor });
  }

  /** After an edit while the person is in the popover: stays beside the thread's words, and says so when they are gone. */
  #followThreads(controller: EditorController): void {
    const anchored = new Set(findCommentThreads(controller.doc).map(({ thread }) => thread));
    let first: ThreadSection | null = null;
    for (const section of this.#sections.values()) {
      if (!section.root.isConnected) continue;
      section.isDetached = !anchored.has(section.id);
      this.#renderStatus(section);
      if (section.input.hasAttribute("data-autofocus")) first = section;
    }
    const words = first && threadSelection(controller.doc, first.id);
    // With the words gone it stays where it is.
    if (words && JSON.stringify(words) !== JSON.stringify(this.#target)) this.#moveTo(words);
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
    const stop = list.subscribe(() => {
      styleResolvedThreads(this, list);
      this.#followList(list);
    });
    this.#source = { list, stop };
    void list.load();
    styleResolvedThreads(this, list);
  }

  /** A thread someone else deleted says so in its place, until they bring it back. */
  #followList(list: DocumentThreads): void {
    const listed = new Map(list.threads.map((thread) => [thread.id, thread]));
    for (const section of this.#sections.values()) {
      if (section.deletedFrom || section.isDeleting) continue;
      const thread = listed.get(section.id);
      if (thread && section.isGone) {
        section.thread = thread;
        this.#renderThread(section);
      } else if (!thread && section.isListed && !section.isGone) {
        section.isGone = true;
        this.#renderStatus(section);
        this.#renderActions(section);
      }
    }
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
        this.#focus(input);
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
    if (!this.#parts || !this.isAvailable || this.#isPlacing || this.#shown?.kind === "compose") return;
    // The person is in the popover: only they close it, or the next key would go somewhere else.
    if (this.#shown && this.isOpen && this.#hasFocus()) {
      if (cause === "typing") this.#followThreads(controller);
      return;
    }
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
    return canEdit(controller, "addComment", { thread: PLACEHOLDER_THREAD });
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
        if (!section.thread) section.loadStatus = messages.loading;
      }
      this.#showSections(controller, sections, caretKey, null);
      this.#open(true);
    }
    const found = await Promise.all(ids.map(async (id) => ({ id, ...(await readThread(store, documentId, id)) })));
    // The caret moved on, the popover was dismissed, or it was asked for again: this answer is old.
    if (request !== this.#request || this.controller !== controller || this.#shown?.kind === "compose") return;
    this.#loading = null;
    const hadFocus = this.#hasFocus();
    if (!hadFocus && this.#threadsAtCaret(controller).join(" ") !== caretKey) return;
    // Whoever is in the popover is told what became of it, also when another request had the threads read again.
    const isWaitedFor = isFocused || hadFocus;
    const list = documentThreads(store, documentId);
    for (const { thread } of found) if (thread) list.change(thread);
    const sections: ThreadSection[] = [];
    let unread: string | null = null;
    for (const { id, thread, error } of found) {
      const section = thread ? this.#sectionFor(id) : this.#sections.get(id);
      if (section && thread) {
        section.thread = thread;
        this.#renderThread(section);
        sections.push(section);
      } else if (section?.deletedFrom) {
        sections.push(section);
      } else if (section && (section.input.value !== "" || (error !== null && section.root.isConnected && hadFocus))) {
        // What was typed is never taken away, and a box being typed in stays: Reply tries again.
        section.loadStatus = error ?? messages.threadGone;
        sections.push(section);
      } else {
        unread ??= error ?? (isWaitedFor ? messages.threadGone : null);
      }
    }
    if (sections.length === 0 && unread === null) {
      this.#closeThreads();
      return;
    }
    this.#showSections(controller, sections, caretKey, unread);
    if (!this.isOpen) this.#open(false);
    // The box that had the focus is gone (its thread doesn't exist): the message has it, not another thread's box.
    else if (hadFocus && !this.#hasFocus()) this.#focus(this.#parts.loadError);
  }

  /** Shows these threads' sections, and `unread`, why a thread without a section can't be shown. */
  #showSections(controller: EditorController, sections: readonly ThreadSection[], caretKey: string, unread: string | null): void {
    const { threads: container, loadError } = this.#parts;
    // A reply that wasn't sent stays with its thread, hidden, until it is sent.
    for (const [id, section] of this.#sections) {
      if (sections.includes(section)) continue;
      section.root.remove();
      if (section.input.value === "" && !section.isBusy) this.#sections.delete(id);
    }
    // Only a section out of place is moved: moving the box being typed in would end the typing.
    sections.forEach((section, index) => {
      if (container.children[index] !== section.root) container.insertBefore(section.root, container.children[index] ?? null);
      section.input.toggleAttribute("data-autofocus", index === 0);
    });
    this.#showError(loadError, unread);
    // With no reply box to go to, the message takes the focus: what the person types next must not land in the text.
    loadError.toggleAttribute("data-autofocus", sections.length === 0);
    // The same visit goes on when its threads arrive.
    if (this.#shown?.kind !== "threads" || this.#shown.caretKey !== caretKey) {
      this.#shown = { kind: "threads", caretKey };
      this.#target = null;
    }
    this.#followThreads(controller);
    this.#showView("threads");
  }

  /** Whether the focus is in the popover. */
  #hasFocus(): boolean {
    const { content } = this.#parts;
    return content.contains(this.#focused());
  }

  #focused(): Element | null {
    return (this.#parts.content.getRootNode() as Document | ShadowRoot).activeElement;
  }

  #focusFirst(): void {
    const first = this.#parts.content.querySelector<HTMLElement>("[data-autofocus]");
    if (first) this.#focus(first);
  }

  #focus(element: HTMLElement): void {
    // The popover may not be beside its text yet: focusing it must not scroll the page there.
    element.focus({ preventScroll: true });
    this.#showFocusedForm();
  }

  /** The form the focus is in, if it is in one of the popover's. */
  #focusedForm(): HTMLFormElement | null {
    return this.#hasFocus() ? this.#focused()!.closest("form") : null;
  }

  /** Scrolls the popover, and only that, so the form with the focus is in view: its box first, when not all of it fits. */
  #showFocusedForm(): void {
    const { content } = this.#parts;
    const form = this.#focusedForm();
    if (form) {
      // Offsets, not rectangles: the popover may be growing in. It is the form's offset parent.
      const bottom = form.offsetTop + form.offsetHeight - content.clientHeight;
      if (content.scrollTop < bottom) content.scrollTop = bottom;
      if (content.scrollTop > form.offsetTop) content.scrollTop = form.offsetTop;
    }
    this.#lookAtForm();
  }

  /** Notes whether the form with the focus is in view, for the next change in size. */
  #lookAtForm(): void {
    const { content } = this.#parts;
    const form = this.#focusedForm();
    this.#lastSize = this.#size();
    if (!form) {
      this.#isFormInView = false;
      return;
    }
    const top = form.offsetTop - content.scrollTop;
    // All of it, or as much as there is room for. A pixel off is rounding.
    this.#isFormInView = top >= -1 && (top + form.offsetHeight <= content.clientHeight + 1 || top <= 1);
  }

  #size(): string {
    const { content } = this.#parts;
    return `${content.clientHeight} ${content.scrollHeight}`;
  }

  /** Settles once no input method is composing in `box`: changing a box before that writes the composed text twice. */
  async #compositionEnd(box: HTMLElement): Promise<void> {
    while (this.#composition?.box === box) await this.#composition.ended;
  }

  /**
   * The rule for a request that finishes, a write or a read: it changes its own form, and ends the visit (the popover
   * closes and the person is back in the text, after the words) only when this is true. The popover still shows what
   * the request was sent from, the person isn't in another form, and nothing more was written in this one. Otherwise
   * the person stays in the popover and is told there what happened, so the next key goes where the last one did.
   */
  #isDone(visit: Visit | null, { root, input }: Draft | ThreadSection): boolean {
    if (visit === null || this.#shown !== visit || !this.isOpen || input.value.trim() !== "") return false;
    // Its own button is disabled while the request runs, which can put the focus on the popover itself.
    const form = this.#focusedForm();
    return form === null || root.contains(form);
  }

  /** Drops the answer of the threads being read. */
  #cancelLoad(): void {
    this.#request++;
    this.#loading = null;
  }

  #showView(view: "compose" | "threads"): void {
    const { threads, loadError, content } = this.#parts;
    const compose = content.querySelector<HTMLElement>("form[data-compose]");
    compose?.toggleAttribute("hidden", view !== "compose");
    compose?.querySelector("textarea")!.toggleAttribute("data-autofocus", view === "compose");
    threads.hidden = view !== "threads";
    if (view === "compose") {
      loadError.hidden = true;
      loadError.removeAttribute("data-autofocus");
    }
    content.dataset["view"] = view;
  }

  /** Opens beside the text, or moves there when open. `isFocused`: focus goes into the box (the person asked for it), else it stays in the text. */
  #open(isFocused: boolean): void {
    const { popover, content } = this.#parts;
    const wasOpen = popover.open;
    content.setAttribute("initial-focus", isFocused ? "[data-autofocus]" : "none");
    // Opened by an arrow key or a shortcut: no entrance animation.
    if (!wasOpen) markInstant(content);
    if (isFocused) this.#scrollToSelection();
    void popover.api.open({ anchor: this.#anchor });
    // The popover would move the focus a frame later, and only when it wasn't open: keys pressed until then would go to the text.
    if (isFocused) this.#focusFirst();
  }

  /** Someone who chose a thread in the panel, or pressed the shortcut after scrolling away, sees the words and the box beside them. */
  #scrollToSelection(): void {
    const selection = this.controller?.selection;
    if (!this.controller || selection?.kind !== "text") return;
    const { anchor, head } = selection;
    const from = anchor.blockId === head.blockId ? Math.min(anchor.offset, head.offset) : head.offset;
    const to = anchor.blockId === head.blockId ? Math.max(anchor.offset, head.offset) : head.offset;
    shownView(this.controller)?.scrollToText({ blockId: head.blockId, from, to });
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

  #draftFor(controller: EditorController, selection: Selection, anchor: CommentAnchor): Draft {
    const template = this.ownerDocument.createElement("template");
    template.innerHTML = draftMarkup;
    const root = template.content.firstElementChild as HTMLFormElement;
    return {
      kind: "compose",
      root,
      input: root.querySelector("textarea")!,
      error: root.querySelector(".molat-comment-error")!,
      submit: root.querySelector("button")!,
      controller,
      selection,
      anchor,
      isBackward: isBackwardSelection(controller.doc, selection),
      created: null,
      isBusy: false,
    };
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
        status: root.querySelector(".molat-comment-status")!,
        input: root.querySelector("textarea")!,
        error: root.querySelector(".molat-comment-error")!,
        submit: root.querySelector("button[type=submit]")!,
        resolve: root.querySelector('button[data-action="resolve"]')!,
        remove: root.querySelector('button[data-action="delete"]')!,
        deleted: {
          root: root.querySelector(".molat-comment-deleted")!,
          text: root.querySelector(".molat-comment-deleted p")!,
          undo: root.querySelector('button[data-action="undo-delete"]')!,
        },
        deletedFrom: null,
        isListed: false,
        isDeleting: false,
        isGone: false,
        thread: null,
        loadStatus: null,
        isDetached: false,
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

  #renderStatus(section: ThreadSection): void {
    const text = section.isGone ? messages.threadGone : [section.loadStatus, section.isDetached ? messages.wordsRemoved : null].filter((part) => part !== null).join(" ");
    // Only when it changed, so a screen reader hears it once.
    if (section.status.textContent !== text) section.status.textContent = text;
    section.status.hidden = text === "";
  }

  #renderThread(section: ThreadSection): void {
    const { thread } = section;
    if (!thread) return;
    section.loadStatus = null;
    section.isGone = false;
    section.isListed = true;
    this.#showDeleted(section, null);
    this.#renderStatus(section);
    this.#renderActions(section);
    this.#renderComments(section);
    section.root.toggleAttribute("data-resolved", thread.isResolved);
    section.resolve.textContent = thread.isResolved ? "Reopen" : "Resolve";
  }

  #renderActions(section: ThreadSection): void {
    const isThere = section.thread !== null && !section.isGone;
    section.resolve.hidden = !isThere;
    // Deleting takes the thread's mark out of the text, so it needs a text that can be changed.
    section.remove.hidden = !isThere || !this.#store?.delete || (this.controller !== null && isReadOnly(this.controller));
  }

  /** Shows that the thread was deleted from `words`, with Undo, in place of the thread; null shows the thread. */
  #showDeleted(section: ThreadSection, words: readonly Selection[] | null): void {
    section.deletedFrom = words;
    section.root.toggleAttribute("data-deleted", words !== null);
    section.deleted.root.hidden = words === null;
    section.deleted.text.textContent = words === null ? "" : messages.threadDeleted;
  }

  #renderComments({ list, thread }: ThreadSection): void {
    if (!thread) return;
    const doc = this.ownerDocument;
    list.replaceChildren(
      ...thread.comments.map((comment) => {
        const item = doc.createElement("li");
        item.className = "molat-comment";
        const head = doc.createElement("div");
        head.className = "molat-comment-head";
        head.append(textElement(doc, "span", "molat-comment-author", commentAuthorName(comment.author, this.#names)));
        const time = timeElement(doc, comment.createdAt);
        if (time) head.append(time);
        item.append(head, textElement(doc, "p", "molat-comment-body", comment.body));
        return item;
      }),
    );
  }

  /** Sends the first comment of a new thread, then puts the thread's mark on the words. Nothing is cleared until both are done. */
  async #create(draft: Draft): Promise<void> {
    const { controller, input } = draft;
    const store = this.#store;
    const documentId = this.#documentId;
    if (!store || documentId === null || draft.isBusy) return;
    const typed = input.value;
    const body = typed.trim();
    if (!draft.created && body === "") {
      this.#showError(draft.error, messages.emptyComment);
      return;
    }
    // The words can't take the comment's mark now: no thread is made that would have no place.
    if (!draft.created && isReadOnly(controller)) {
      this.#showError(draft.error, messages.readOnly);
      return;
    }
    this.#showError(draft.error, null);
    this.#setDraftBusy(draft, true);
    try {
      // Once the store has the thread, a retry only puts the mark on the words: no second thread.
      draft.created ??= { thread: await store.create(documentId, draft.anchor, body), typed };
      const { thread } = draft.created;
      documentThreads(store, documentId).change(thread);
      await this.#compositionEnd(input);
      // The person may have dismissed the form or moved on while the store worked: then the mark goes on
      // quietly, and the caret and focus stay where they are now.
      const isStillHere = this.#shown === draft;
      // The words must still be the ones that were quoted; otherwise the thread stays unmarked (listed as detached in the panel).
      const words = draft.selection;
      const isThere = words !== null && quoteSelection(controller.doc, words)?.quote === draft.anchor.quote;
      const isMarked = isThere && this.#markWords(controller, words, thread.id);
      const isAddedTo = writtenSince(input.value, draft.created.typed).trim() !== "";
      if (isThere && !isMarked && isStillHere && !isAddedTo) {
        // The words are there, so Comment can try again.
        this.#showError(draft.error, messages.notAnchored);
        return;
      }
      this.#dropDraft(draft);
      if (!isStillHere) return;
      this.#placeCaret(controller, afterWords(controller.doc, words ?? controller.selection));
      if (isMarked && !isAddedTo && this.#isDone(draft, draft)) {
        this.#close();
        focusText(controller);
      } else {
        // The thread takes over from the form: with what was added, or to say that its words are gone.
        const ids = this.#threadsAtCaret(controller);
        void this.#showThreads(controller, ids.includes(thread.id) ? ids : [thread.id], true);
        this.#focus(this.#sectionFor(thread.id).input);
      }
    } catch (error) {
      this.#showError(draft.error, describeStoreError(error));
    } finally {
      this.#setDraftBusy(draft, false);
    }
  }

  #setDraftBusy(draft: Draft, isBusy: boolean): void {
    draft.isBusy = isBusy;
    draft.submit.disabled = isBusy;
  }

  /** Lets go of a form for a new thread. What was added after the comment was sent becomes an unsent reply to it. */
  #dropDraft(draft: Draft): void {
    this.#drafts.delete(draft);
    if (!draft.created) return;
    const { thread, typed } = draft.created;
    const added = writtenSince(draft.input.value, typed);
    draft.input.value = "";
    if (added.trim() === "") return;
    const section = this.#sectionFor(thread.id);
    section.thread ??= thread;
    section.input.value += added;
    this.#renderThread(section);
  }

  /** Puts the thread's mark on the words the comment was written for. The selection ends up where it was. */
  #markWords(controller: EditorController, words: Selection, thread: string): boolean {
    const before = controller.selection;
    const isMarked = this.#placeCaret(controller, words, () => runEdit(controller, "addComment", { thread }).ok);
    this.#placeCaret(controller, before);
    return isMarked;
  }

  /** Selects this without opening or closing anything over it, and then does `then`. */
  #placeCaret(controller: EditorController, selection: Selection, then: () => boolean = () => true): boolean {
    return this.#placeQuietly(() => controller.apply({ ops: [], actor: controller.actor, selectionBefore: controller.selection, selectionAfter: selection, addToHistory: false }).ok && then());
  }

  /** Does `change` without opening or closing anything over it. */
  #placeQuietly(change: () => boolean): boolean {
    const wasPlacing = this.#isPlacing;
    this.#isPlacing = true;
    try {
      return change();
    } finally {
      this.#isPlacing = wasPlacing;
    }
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
        section.loadStatus = messages.loading;
        this.#renderStatus(section);
        const { thread, error } = await readThread(store, documentId, section.id);
        if (!thread) {
          section.loadStatus = error ?? messages.threadGone;
          this.#renderStatus(section);
          return;
        }
        section.thread ??= thread;
      }
      const comment = await store.reply(section.id, body);
      const holdsReply = (thread: CommentThread) => thread.comments.some((existing) => existing.id === comment.id);
      this.#showWritten(section, (thread) => (holdsReply(thread) ? thread : { ...thread, comments: [...thread.comments, comment] }), holdsReply);
      this.#loadAgain();
      await this.#compositionEnd(section.input);
      // Words typed while it was sent stay.
      section.input.value = writtenSince(section.input.value, typed);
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
    const visit = this.#shown;
    const isResolved = !section.thread.isResolved;
    this.#showError(section.error, null);
    this.#setBusy(section, true);
    try {
      await store.resolve(section.id, isResolved);
      this.#showWritten(section, (thread) => ({ ...thread, isResolved }), (thread) => thread.isResolved === isResolved);
      // Resolved: the thread is done with, so the popover closes and the person is back in the text.
      const { controller } = this;
      if (isResolved && controller && this.#isDone(visit, section)) {
        const words = threadSelection(controller.doc, section.id);
        if (words) this.#placeCaret(controller, afterWords(controller.doc, words));
        // The caret is at the edge of the thread, which isn't a reason to open it again.
        this.#dismissedFor = this.#threadsAtCaret(controller).join(" ");
        this.#close();
        focusText(controller);
      } else {
        this.#loadAgain();
      }
    } catch (error) {
      this.#showError(section.error, describeStoreError(error));
    } finally {
      this.#setBusy(section, false);
    }
  }

  /** Deletes the thread, then takes its mark out of the text. The popover stays, with Undo in the thread's place, until the person leaves it. */
  async #delete(section: ThreadSection): Promise<void> {
    const store = this.#store;
    const { controller } = this;
    if (!store?.delete || !controller || section.isBusy || !section.thread) return;
    if (isReadOnly(controller)) {
      this.#showError(section.error, messages.deleteReadOnly);
      return;
    }
    const visit = this.#shown;
    const list = this.#source?.list;
    this.#showError(section.error, null);
    this.#setBusy(section, true);
    section.isDeleting = true;
    try {
      await store.delete(section.id, true);
    } catch (error) {
      this.#showError(section.error, isBackendError(error) && error.kind === "forbidden" ? messages.deleteForbidden : describeStoreError(error));
      return;
    } finally {
      section.isDeleting = false;
      this.#setBusy(section, false);
    }
    const words = (findCommentThreads(controller.doc).find(({ thread }) => thread === section.id)?.ranges ?? []).map(
      ({ blockId, from, to }): Selection => ({ kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } }),
    );
    // Before the mark and the list change: what they set off then knows the thread is deleted.
    this.#showDeleted(section, words);
    if (words.length > 0) this.#placeQuietly(() => runEdit(controller, "removeComment", { thread: section.id }).ok);
    list?.remove(section.id);
    // Its own button is gone, so the focus goes to Undo, unless the person is in another form by now.
    const form = this.#focusedForm();
    if (this.#shown === visit && this.isOpen && (form === null || section.root.contains(form))) this.#focus(section.deleted.undo);
    this.#loadAgain();
  }

  /** Brings back the thread this person just deleted, and puts its mark back on the words it was on, where they are now. */
  async #undoDelete(section: ThreadSection): Promise<void> {
    const store = this.#store;
    const documentId = this.#documentId;
    const { controller } = this;
    if (!store?.delete || documentId === null || !controller || section.isBusy || !section.deletedFrom) return;
    const list = this.#source?.list;
    const hadFocus = section.root.contains(this.#focused());
    this.#setBusy(section, true);
    try {
      await store.delete(section.id, false);
      const { thread } = await readThread(store, documentId, section.id);
      section.thread = thread ?? section.thread;
      if (this.controller === controller) for (const words of section.deletedFrom ?? []) this.#markWords(controller, words, section.id);
      this.#renderThread(section);
      if (section.thread) list?.change(section.thread);
    } catch (error) {
      section.deleted.text.textContent = describeStoreError(error);
      return;
    } finally {
      this.#setBusy(section, false);
    }
    if (!section.root.isConnected || !this.isOpen) return;
    this.#followThreads(controller);
    if (hadFocus) this.#focus(section.input);
  }

  /** After a write: an answer still on its way may be from before it, so the threads are read again. */
  #loadAgain(): void {
    if (this.#loading && this.controller && this.#shown?.kind === "threads") void this.#showThreads(this.controller, this.#loading, false);
  }

  /**
   * Shows what was just written, put into the newest thread known: others can have answered or resolved it since it was
   * opened. A store that doesn't push its threads is asked for it once more; `isIn` says whether its answer has the write.
   */
  #showWritten(section: ThreadSection, write: (thread: CommentThread) => CommentThread, isIn: (thread: CommentThread) => boolean): void {
    const store = this.#store;
    const documentId = this.#documentId;
    const list = this.#source?.list;
    const show = (thread: CommentThread): void => {
      section.thread = thread;
      this.#renderThread(section);
      list?.change(thread);
    };
    const known = list?.threads.find((listed) => listed.id === section.id) ?? section.thread;
    if (!known) return;
    const written = write(known);
    show(written);
    if (!store || documentId === null || store.subscribe) return;
    void readThread(store, documentId, section.id).then(({ thread }) => {
      if (thread && section.thread === written && isIn(thread)) show(thread);
    });
  }

  #setBusy(section: ThreadSection, isBusy: boolean): void {
    section.isBusy = isBusy;
    section.submit.disabled = isBusy;
    section.resolve.disabled = isBusy;
    section.remove.disabled = isBusy;
    section.deleted.undo.disabled = isBusy;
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

/** What was written in a box after `sent` was sent from it. */
function writtenSince(value: string, sent: string): string {
  return value.startsWith(sent) ? value.slice(sent.length) : value;
}

/** A caret at the end of selected words. */
function afterWords(doc: Doc, words: Selection): Selection {
  if (words.kind !== "text") return words;
  const end = isBackwardSelection(doc, words) ? words.anchor : words.head;
  return { kind: "text", anchor: end, head: end };
}

/** Whether two selections cover the same words, whichever way each was made. */
function isSameWords(a: Selection, b: Selection): boolean {
  if (a.kind !== "text" || b.kind !== "text") return false;
  const isSame = (one: Point, other: Point) => one.blockId === other.blockId && one.offset === other.offset;
  return (isSame(a.anchor, b.anchor) && isSame(a.head, b.head)) || (isSame(a.anchor, b.head) && isSame(a.head, b.anchor));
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
