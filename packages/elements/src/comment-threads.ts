// What the comment elements share about one document's threads: the list read from the store, kept in
// step as threads are written, the words shown for a store error, and the style of resolved threads.
import { isBackendError, type CommentStore, type CommentThread } from "@molat/backend";
import { isReviewId } from "@molat/engine";

/** The threads of one document in one store, shared by every comment element given that store and document. */
export interface DocumentThreads {
  /** The last list read from the store, with the threads written since. */
  readonly threads: readonly CommentThread[];
  /** Why the last read failed, in words for the person; null while the list is current. */
  readonly loadError: string | null;
  /** Reads the list once: later calls wait for that read. Never rejects: a failure is in `loadError`. */
  load(): Promise<void>;
  /** Reads the list again. Never rejects: a failure is in `loadError`. */
  refresh(): Promise<void>;
  /** Puts in a thread just read or written: replaces the listed one with its id, or adds it. */
  change(thread: CommentThread): void;
  /** Takes out a thread that was just deleted. */
  remove(threadId: string): void;
  /** Calls `listener` whenever `threads` or `loadError` changes. Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void;
}

const registry = new WeakMap<CommentStore, Map<string, DocumentThreads>>();

/** The shared list for a document in a store: the same object for the same store and document id. */
export function documentThreads(store: CommentStore, documentId: string): DocumentThreads {
  let documents = registry.get(store);
  if (!documents) registry.set(store, (documents = new Map()));
  let found = documents.get(documentId);
  if (!found) documents.set(documentId, (found = createDocumentThreads(store, documentId)));
  return found;
}

function createDocumentThreads(store: CommentStore, documentId: string): DocumentThreads {
  let threads: readonly CommentThread[] = [];
  let loadError: string | null = null;
  let latestRead = 0;
  let firstRead: Promise<void> | null = null;
  let stopWatching: (() => void) | null = null;
  /** What was written since the last read began, null for a deleted thread: that read's answer may be from before it. */
  const written = new Map<string, CommentThread | null>();
  const listeners = new Set<() => void>();
  const write = (list: readonly CommentThread[], id: string, thread: CommentThread | null): readonly CommentThread[] => {
    if (!thread) return list.filter((listed) => listed.id !== id);
    return list.some((listed) => listed.id === id) ? list.map((listed) => (listed.id === id ? thread : listed)) : [...list, thread];
  };
  const emit = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    get threads() {
      return threads;
    },
    get loadError() {
      return loadError;
    },
    load() {
      return (firstRead ??= this.refresh());
    },
    async refresh() {
      const read = ++latestRead;
      written.clear();
      try {
        const list = await store.list(documentId);
        if (read !== latestRead) return;
        threads = list;
        for (const [id, thread] of written) threads = write(threads, id, thread);
        loadError = null;
      } catch (error) {
        if (read !== latestRead) return;
        loadError = describeStoreError(error);
      }
      emit();
    },
    change(thread) {
      written.set(thread.id, thread);
      threads = write(threads, thread.id, thread);
      emit();
    },
    remove(threadId) {
      written.set(threadId, null);
      threads = write(threads, threadId, null);
      emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      // A store that pushes its list is followed while anyone listens.
      if (listeners.size === 1 && store.subscribe) {
        stopWatching = store.subscribe(documentId, (list) => {
          latestRead++;
          threads = list;
          loadError = null;
          emit();
        });
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stopWatching?.();
          stopWatching = null;
        }
      };
    },
  };
}

/**
 * Words for a store failure, for the person who just tried to read or write comments. Their typed text is
 * still there, so the messages say to try again where trying again can help.
 */
export function describeStoreError(error: unknown): string {
  if (!isBackendError(error)) return "Something went wrong. What you wrote is kept; try again.";
  switch (error.kind) {
    case "forbidden":
      return "You don't have permission to comment on this document.";
    case "unauthorized":
      return "You're signed out. Sign in again, then try again.";
    case "too-large":
      return "That's too long to post. Shorten it and try again.";
    case "invalid":
      return "That can't be posted. Check it and try again.";
    case "not-found":
      return "This comment thread no longer exists.";
    case "rate-limited":
      return "Too many requests right now. Wait a moment and try again.";
    case "conflict":
      return "The thread changed while you were writing. Try again.";
    default:
      return "Can't reach the comments service. What you wrote is kept; try again.";
  }
}

/** The most resolved threads one style sheet names. */
const MAX_RESOLVED_STYLED = 2000;

let nextStyleNumber = 0;
const styleNumbers = new WeakMap<DocumentThreads, number>();
/** The elements styling each list's resolved threads, with the page or shadow root their style element is in. */
const stylingHosts = new WeakMap<DocumentThreads, Map<Element, ParentNode>>();

/** Where `host`'s style element goes: its shadow root, else the page's head. */
function styleParentOf(host: Element): ParentNode | null {
  const root = host.getRootNode();
  return root.nodeType === 11 ? (root as ParentNode) : host.ownerDocument.head;
}

function resolvedStyleIn(parent: ParentNode, list: DocumentThreads): HTMLStyleElement | null {
  const number = styleNumbers.get(list);
  return number === undefined ? null : parent.querySelector<HTMLStyleElement>(`style[data-molat-resolved-threads="${number}"]`);
}

/** `host` no longer styles `list`'s resolved threads: the style element goes once no other element there uses it. */
export function stopStylingResolvedThreads(host: Element, list: DocumentThreads): void {
  const hosts = stylingHosts.get(list);
  const parent = hosts?.get(host);
  if (!hosts || !parent) return;
  hosts.delete(host);
  for (const other of hosts.values()) if (other === parent) return;
  resolvedStyleIn(parent, list)?.remove();
}

/**
 * Styles the text of resolved threads as resolved (no highlight), with one style element beside `host`'s
 * page or shadow root. The view renders each comment mark with its thread id, so a rule per id reaches it.
 */
export function styleResolvedThreads(host: Element, list: DocumentThreads): void {
  const parent = styleParentOf(host);
  if (!parent) return;
  let number = styleNumbers.get(list);
  if (number === undefined) styleNumbers.set(list, (number = ++nextStyleNumber));
  let hosts = stylingHosts.get(list);
  if (!hosts) stylingHosts.set(list, (hosts = new Map()));
  hosts.set(host, parent);
  const resolved = list.threads.filter((thread) => thread.isResolved && isReviewId(thread.id)).slice(0, MAX_RESOLVED_STYLED);
  let style = resolvedStyleIn(parent, list);
  if (resolved.length === 0) {
    style?.remove();
    return;
  }
  if (!style) {
    style = host.ownerDocument.createElement("style");
    style.setAttribute("data-molat-resolved-threads", String(number));
    parent.append(style);
  }
  // Ids are checked above: letters, digits, "_" and "-" only, so they can't end the selector or the rule.
  const rules = resolved
    .map(
      ({ id }) =>
        `[data-comment-thread="${id}"] { --molat-comment-background: var(--molat-comment-resolved-background, transparent); text-decoration: underline dotted var(--molat-text-muted, currentColor); }`,
    )
    .join("\n");
  if (style.textContent !== rules) style.textContent = rules;
}
