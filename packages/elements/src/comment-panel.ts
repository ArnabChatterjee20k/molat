import type { CommentStore, CommentThread } from "@molat/backend";
import { findCommentThreads, type EditorChange, type EditorController } from "@molat/engine";
import { detachedSelection, mayChangeThreads, threadSelection } from "./comment-text.ts";
import { documentThreads, stopStylingResolvedThreads, styleResolvedThreads, type DocumentThreads } from "./comment-threads.ts";
import { commentAuthorName, type AuthorNames } from "@molat/view";
import { textElement, timeElement } from "./comment-view.ts";
import { define, EditorElement, findCommentPopover, setMarkup } from "./editor-element.ts";
import { authorNamesOf, focusText } from "./shown-views.ts";

/** The most threads one list shows; a document can hold far more, and one list stays quick to build. */
export const MAX_LISTED_THREADS = 500;

/**
 * `<molat-comment-panel>`: the document's comment threads in a list. Open threads come first, in the order
 * their words appear, then those whose words were deleted ("detached", shown with the words they were
 * started on); resolved threads are in a collapsible section. Choosing one selects its words and opens it in
 * the editor's comment popover, if there is one, ready for a reply. Give it the
 * document's `CommentStore`, a `documentId` and a `controller`.
 */
export class MolatCommentPanel extends EditorElement {
  protected static override readonly earlyProperties = ["controller", "store", "documentId"];

  #store: CommentStore | null = null;
  /** What the authors shown were named with. */
  #names: AuthorNames | null = null;
  #documentId: string | null = null;
  #source: { readonly list: DocumentThreads; readonly stop: () => void } | null = null;
  /** The thread ids the document's text carries now, and their order; null before the first look. */
  #anchored: { readonly signature: string; readonly order: ReadonlyMap<string, number> } | null = null;
  /** Thread ids found in the text that the list didn't have: read once, so a mark without a thread doesn't read the list again and again. */
  readonly #lookedFor = new Set<string>();
  #isScanQueued = false;
  #parts!: {
    status: HTMLElement;
    empty: HTMLElement;
    open: HTMLElement;
    resolved: HTMLDetailsElement;
    resolvedCount: HTMLElement;
    resolvedList: HTMLElement;
  };

  /** Where threads are read from. */
  get store(): CommentStore | null {
    return this.#store;
  }

  set store(store: CommentStore | null) {
    if (store === this.#store) return;
    this.#store = store;
    this.#sourceChanged();
  }

  /** The document whose threads are listed. */
  get documentId(): string | null {
    return this.#documentId;
  }

  set documentId(documentId: string | null) {
    if (documentId === this.#documentId) return;
    this.#documentId = documentId;
    this.#sourceChanged();
  }

  protected build(): void {
    setMarkup(this, `
      <section class="molat-comment-panel" aria-label="Comments">
        <h2 class="molat-comment-panel-title">Comments</h2>
        <p class="molat-comment-error" data-status hidden></p>
        <p class="molat-comment-empty" hidden>No comments yet.</p>
        <ol class="molat-comment-items" data-open></ol>
        <details class="molat-comment-resolved" hidden>
          <summary>Resolved (<span data-count>0</span>)</summary>
          <ol class="molat-comment-items" data-resolved></ol>
        </details>
      </section>
    `);
    this.#parts = {
      status: this.querySelector("[data-status]")!,
      empty: this.querySelector(".molat-comment-empty")!,
      open: this.querySelector("ol[data-open]")!,
      resolved: this.querySelector("details")!,
      resolvedCount: this.querySelector("[data-count]")!,
      resolvedList: this.querySelector("ol[data-resolved]")!,
    };
    this.addEventListener("click", (event) => {
      const id = (event.target as Element).closest<HTMLElement>("button[data-thread]")?.dataset["thread"];
      if (id !== undefined) this.#select(id);
    });
  }

  protected update(controller: EditorController, change?: EditorChange): void {
    const names = authorNamesOf(controller);
    const isRenamed = names !== this.#names;
    this.#names = names;
    this.#attachSource();
    if (isRenamed) this.#render();
    // The first look is at once; after that, one look per burst of typing.
    if (!change) this.#scan();
    else if (!this.#isScanQueued && change.transaction.ops.some(mayChangeThreads)) {
      this.#isScanQueued = true;
      queueMicrotask(() => {
        this.#isScanQueued = false;
        this.#scan();
      });
    }
  }

  protected override release(): void {
    this.#detachSource();
    this.#anchored = null;
  }

  #sourceChanged(): void {
    this.#detachSource();
    this.#lookedFor.clear();
    if (this.controller && this.isConnected) {
      this.#attachSource();
      this.#scan();
    }
  }

  #attachSource(): void {
    const store = this.#store;
    const documentId = this.#documentId;
    if (!store || documentId === null || this.#source) return;
    const list = documentThreads(store, documentId);
    const stop = list.subscribe(() => {
      styleResolvedThreads(this, list);
      this.#render();
    });
    this.#source = { list, stop };
    void list.load();
    styleResolvedThreads(this, list);
  }

  #detachSource(): void {
    if (this.#source) stopStylingResolvedThreads(this, this.#source.list);
    this.#source?.stop();
    this.#source = null;
  }

  /** Looks at which threads the text carries. Draws the list again only when that changed. */
  #scan(): void {
    const controller = this.controller;
    if (!controller || !this.#parts) return;
    const found = findCommentThreads(controller.doc);
    const signature = found.map(({ thread }) => thread).join(" ");
    if (this.#anchored?.signature === signature) return;
    this.#anchored = { signature, order: new Map(found.map(({ thread }, index) => [thread, index])) };
    const list = this.#source?.list;
    if (list) {
      // A thread a peer started: its mark arrived, so read the list for it, once.
      const listed = new Set(list.threads.map((thread) => thread.id));
      const unknown = found.filter(({ thread }) => !listed.has(thread) && !this.#lookedFor.has(thread));
      for (const { thread } of unknown) this.#lookedFor.add(thread);
      if (unknown.length > 0) void list.refresh();
    }
    this.#render();
  }

  #render(): void {
    if (!this.#parts) return;
    const list = this.#source?.list;
    const { status, empty, open, resolved, resolvedCount, resolvedList } = this.#parts;
    const order = this.#anchored?.order ?? new Map<string, number>();
    const threads = [...(list?.threads ?? [])];
    // Words that are still in the text, in their order; then the threads whose words are gone.
    const rank = (thread: CommentThread) => order.get(thread.id) ?? Number.MAX_SAFE_INTEGER;
    threads.sort((a, b) => rank(a) - rank(b));
    status.hidden = !list?.loadError;
    status.textContent = list?.loadError ?? "";
    const openThreads = threads.filter((thread) => !thread.isResolved);
    const resolvedThreads = threads.filter((thread) => thread.isResolved);
    empty.hidden = threads.length > 0 || list?.loadError != null;
    const root = this.getRootNode() as Document | ShadowRoot;
    const focused = root.activeElement instanceof HTMLElement && this.contains(root.activeElement) ? root.activeElement : null;
    const focusedAt = focused ? this.#listedButtons().indexOf(focused as HTMLButtonElement) : -1;
    keepOrReplace(open, this.#items(openThreads, order));
    resolved.hidden = resolvedThreads.length === 0;
    resolvedCount.textContent = String(resolvedThreads.length);
    keepOrReplace(resolvedList, this.#items(resolvedThreads, order));
    if (focused && focusedAt >= 0 && root.activeElement !== focused) this.#focusAgain(focused.dataset["thread"], focusedAt);
  }

  /** The threads that can have the focus: those in the closed Resolved list can't. */
  #listedButtons(): HTMLButtonElement[] {
    const { open, resolved, resolvedList } = this.#parts;
    return [open, ...(resolved.open && !resolved.hidden ? [resolvedList] : [])].flatMap((list) => [...list.querySelectorAll<HTMLButtonElement>("button[data-thread]")]);
  }

  /** The focus was on a thread that was drawn again or went away: it goes to that thread, else to the one now in its place. */
  #focusAgain(thread: string | undefined, index: number): void {
    const buttons = this.#listedButtons();
    const next = buttons.find((button) => button.dataset["thread"] === thread) ?? buttons[Math.min(index, buttons.length - 1)];
    (next ?? (this.#parts.resolved.hidden ? null : this.#parts.resolved.querySelector("summary")))?.focus({ preventScroll: true });
  }

  #items(threads: readonly CommentThread[], order: ReadonlyMap<string, number>): HTMLElement[] {
    const doc = this.ownerDocument;
    const items = threads.slice(0, MAX_LISTED_THREADS).map((thread) => {
      const isDetached = !order.has(thread.id);
      const item = doc.createElement("li");
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "molat-comment-item";
      button.dataset["thread"] = thread.id;
      button.toggleAttribute("data-detached", isDetached);
      button.append(textElement(doc, "span", "molat-comment-quote", thread.anchor.quote === "" ? "(no quoted text)" : thread.anchor.quote));
      if (isDetached) button.append(textElement(doc, "span", "molat-comment-detached", "The text was removed"));
      const first = thread.comments[0];
      if (first) button.append(textElement(doc, "span", "molat-comment-excerpt", first.body));
      const meta = doc.createElement("span");
      meta.className = "molat-comment-meta";
      if (first) meta.append(textElement(doc, "span", "molat-comment-author", commentAuthorName(first.author, this.#names)));
      const time = first ? timeElement(doc, first.createdAt) : null;
      if (time) meta.append(time);
      const replies = thread.comments.length - 1;
      if (replies > 0) meta.append(textElement(doc, "span", "molat-comment-replies", replies === 1 ? "1 reply" : `${replies} replies`));
      button.append(meta);
      item.append(button);
      return item;
    });
    if (threads.length > MAX_LISTED_THREADS) {
      const more = doc.createElement("li");
      more.className = "molat-comment-more";
      more.textContent = `${threads.length - MAX_LISTED_THREADS} more not shown`;
      items.push(more);
    }
    return items;
  }

  /** Selects a thread's words (where its mark is, or, for a thread whose words were deleted, where they were) and opens it. */
  #select(id: string): void {
    const controller = this.controller;
    const thread = this.#source?.list.threads.find((listed) => listed.id === id);
    if (!controller || !thread) return;
    const isAnchored = this.#anchored?.order.has(id) ?? false;
    const target = isAnchored ? threadSelection(controller.doc, id) : detachedSelection(controller.doc, thread.anchor);
    if (target) controller.apply({ ops: [], actor: controller.actor, selectionBefore: controller.selection, selectionAfter: target, addToHistory: false });
    focusText(controller);
    findCommentPopover(this, controller, false)?.openThread(id);
  }
}

/** Puts `items` in `list`, keeping the elements of those that look the same, so a press or the focus on them goes on. */
function keepOrReplace(list: HTMLElement, items: readonly HTMLElement[]): void {
  const threadOf = (item: Element) => item.querySelector<HTMLElement>("button")?.dataset["thread"];
  const shown = new Map([...list.children].map((item) => [threadOf(item), item]));
  const next = items.map((item) => {
    const known = shown.get(threadOf(item));
    return known?.isEqualNode(item) ? known : item;
  });
  const kept = new Set<Element>(next);
  for (const item of [...list.children]) if (!kept.has(item)) item.remove();
  // Only an item out of place is moved: moving the focused one would take its focus.
  next.forEach((item, index) => {
    if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
  });
}

define("molat-comment-panel", MolatCommentPanel);

declare global {
  interface HTMLElementTagNameMap {
    "molat-comment-panel": MolatCommentPanel;
  }
}
