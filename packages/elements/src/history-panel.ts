import "@ui-sdk/web/alert-dialog";
import "@ui-sdk/web/button";
import "@ui-sdk/web/collapsible";
import "@ui-sdk/web/timeline";
import { isBackendError } from "@molat/backend";
import type { Actor, Doc } from "@molat/engine";
import { adoptEarlyProperties, define, setMarkup, uniqueId } from "./editor-element.ts";
import { authorLabel } from "./suggestion-reading.ts";
import { versionChanges, type VersionChange, type VersionChangeKind } from "./version-changes.ts";

// On the server there is no HTMLElement; the class still loads and nothing registers.
const ElementBase = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

/** One saved version of a document: a commit that changed it. The same shape as `@molat/backend-git`'s `GitHistoryEntry`. */
export interface HistoryEntry {
  /** The version's id, passed back to `restore`. */
  readonly commit: string;
  readonly authorName: string;
  /** When it was saved, ISO 8601. */
  readonly date: string;
  /** The commit's first line. */
  readonly subject: string;
  /** Who made it, when the store recorded that. A label, not a verified identity. */
  readonly actor?: Actor;
}

/**
 * The part of a store the history panel reads and writes: `@molat/backend-git`'s local and GitHub stores have
 * these members, so either works, and so does any object that has them.
 */
export interface DocumentHistory {
  /** The versions of the document, newest first. */
  listHistory(documentId: string, options?: { readonly limit?: number }): Promise<readonly HistoryEntry[]>;
  /** The document as it was in `commit`, or null when that version has none. With it, the panel shows what each version changed. */
  loadAt?(documentId: string, commit: string): Promise<{ readonly doc: Doc } | null>;
  /**
   * Saves the document as it was in `commit` as a new version on top of `baseVersion`. Leave it out for someone who
   * may only read the document: the versions are then listed without Restore buttons.
   */
  restore?(documentId: string, commit: string, baseVersion: string | null): Promise<{ readonly version: string }>;
}

/** What `molat-history-restore` carries: the version restored, and the document's new version, to load and continue from. */
export interface HistoryRestoreDetail {
  readonly documentId: string;
  readonly commit: string;
  readonly version: string;
}

/** Fired on the panel (bubbling, composed) once a version is restored. The host loads the document again. */
export const HISTORY_RESTORE_EVENT = "molat-history-restore";

export interface MolatHistoryPanelEventMap {
  /** A version was restored and saved as the newest one. */
  "molat-history-restore": CustomEvent<HistoryRestoreDetail>;
}

/** The most versions the panel asks for and shows. */
export const MAX_LISTED_VERSIONS = 50;

/** The most characters of a subject or a name the panel shows. Both come from the repository, so anyone could have written them. */
const MAX_SHOWN_LENGTH = 120;

const changeNames: Readonly<Record<VersionChangeKind, string>> = { added: "Added", removed: "Removed", changed: "Changed", moved: "Moved", formatted: "Formatted" };

type CollapsibleElement = HTMLElement & { open: boolean };
type AlertDialogElement = HTMLElement & { open: boolean; api: { getPayload(): unknown } };
type AlertDialogTrigger = HTMLElement & { payload: unknown };
type ActionEvent = CustomEvent<{ waitUntil(promise: Promise<unknown>): void }>;

interface Parts {
  status: HTMLElement;
  list: HTMLElement;
  dialog: AlertDialogElement;
  description: HTMLElement;
  error: HTMLElement;
}

/** Text from outside on one line, cut to `limit` characters (ellipsis included) without splitting a surrogate pair. */
function shownText(text: unknown, limit = MAX_SHOWN_LENGTH): string {
  const line = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (line.length <= limit) return line;
  let end = limit - 1;
  const last = line.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${line.slice(0, end).trimEnd()}…`;
}

/** The entry as the panel shows it, or null when the store's answer isn't shaped like one. */
function entryOf(value: unknown): HistoryEntry | null {
  if (typeof value !== "object" || value === null) return null;
  const { commit, authorName, date, subject, actor } = value as Record<string, unknown>;
  if (typeof commit !== "string" || commit === "" || commit.length > 200) return null;
  const isActor = typeof actor === "object" && actor !== null && typeof (actor as Actor).id === "string";
  return {
    commit,
    authorName: shownText(authorName),
    date: typeof date === "string" ? date : "",
    subject: shownText(subject),
    ...(isActor ? { actor: actor as Actor } : {}),
  };
}

function authorOf(entry: HistoryEntry): string {
  return entry.actor ? authorLabel(entry.actor) : entry.authorName || "Unknown author";
}

/** "18 Dec 2026, 14:05" in the page's locale, or null for a date that can't be read. */
function shownDate(date: string): { readonly iso: string; readonly text: string } | null {
  const time = Date.parse(date);
  if (!Number.isFinite(time)) return null;
  const at = new Date(time);
  return { iso: at.toISOString(), text: at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) };
}

/** What a failed restore tells the person, by the store's error kind. */
function restoreFailure(error: unknown): string {
  if (isBackendError(error)) {
    if (error.kind === "conflict") return "The document changed since it was loaded. Load it again, then restore this version.";
    if (error.kind === "not-found") return "This version or the document isn't there anymore.";
    if (error.kind === "forbidden" || error.kind === "unauthorized") return "You can't change this document.";
  }
  return "The version can't be restored right now. Try again.";
}

/**
 * `<molat-history-panel>`: the saved versions of a document, newest first, each with a Restore button.
 * Set `history` (a store with `listHistory` and `restore`, such as `@molat/backend-git`'s), `documentId`, and
 * `version`, the version the editor has loaded. Restore asks first, then saves the old version as a new one on top
 * of `version`; once it is saved the panel fires `molat-history-restore` with the new version, and the host loads
 * the document again. A restore the store refuses (the document changed meanwhile) keeps the question open with
 * the reason. With a store that has `loadAt`, each version also has a Changes button that lists the blocks it added,
 * removed, changed, moved or formatted since the version before it. Changing `documentId` or `history` closes the question, and a restore that ends after the change
 * leaves `version` alone and isn't reported. Subjects and names come from the repository, so they are shown as text only, cut to one short line.
 */
export class MolatHistoryPanel extends ElementBase {
  #history: DocumentHistory | null = null;
  #documentId: string | null = null;
  #version: string | null = null;
  #versions: readonly HistoryEntry[] = [];
  /** The store gave as many versions as were asked for, so there can be older ones. */
  #isListCut = false;
  #parts: Parts | null = null;
  /** Each shown version's row, by commit, so a redraw keeps the row (and the button focus returns to). */
  #rows = new Map<string, HTMLElement>();
  /** Counts loads, so an answer for an earlier document or store is dropped. */
  #loads = 0;
  /** Counts switches of document or store, so a restore that ends after one leaves the panel as it is. */
  #switches = 0;

  get history(): DocumentHistory | null {
    return this.#history;
  }

  set history(history: DocumentHistory | null) {
    if (history === this.#history) return;
    this.#history = history;
    this.#forgetVersions();
    void this.refresh();
  }

  get documentId(): string | null {
    return this.#documentId;
  }

  set documentId(documentId: string | null) {
    if (documentId === this.#documentId) return;
    this.#documentId = documentId;
    this.#forgetVersions();
    void this.refresh();
  }

  /** The version the editor has loaded: a restore is saved on top of it. The panel moves it on after a restore. */
  get version(): string | null {
    return this.#version;
  }

  set version(version: string | null) {
    this.#version = version;
  }

  /** The versions shown, newest first. */
  get versions(): readonly HistoryEntry[] {
    return this.#versions;
  }

  connectedCallback(): void {
    this.#parts ??= this.#build();
    adoptEarlyProperties(this, ["history", "documentId", "version"]);
    void this.refresh();
  }

  /** Reads the versions again. Resolves once they are shown, or the reason they can't be. */
  async refresh(): Promise<void> {
    const parts = this.#parts;
    if (!parts || !this.isConnected) return;
    const load = ++this.#loads;
    const history = this.#history;
    const documentId = this.#documentId;
    if (!history || !documentId) {
      this.#show([], "");
      return;
    }
    parts.status.textContent = this.#versions.length === 0 ? "Loading versions…" : "";
    let answer: unknown;
    try {
      answer = await history.listHistory(documentId, { limit: MAX_LISTED_VERSIONS });
    } catch {
      if (load === this.#loads) this.#show([], "The versions can't be loaded right now.");
      return;
    }
    if (load !== this.#loads) return;
    const entries: HistoryEntry[] = [];
    for (const value of Array.isArray(answer) ? answer.slice(0, MAX_LISTED_VERSIONS) : []) {
      const entry = entryOf(value);
      if (entry && !entries.some((known) => known.commit === entry.commit)) entries.push(entry);
    }
    this.#isListCut = Array.isArray(answer) && answer.length >= MAX_LISTED_VERSIONS;
    this.#show(entries, entries.length === 0 ? "No saved versions yet." : "");
  }

  /** Takes the versions of another document or store out of the page at once, so none of them can be restored into this one. */
  #forgetVersions(): void {
    this.#switches++;
    if (!this.#parts) return;
    this.#show([], "");
    // A question about the previous document must not be answered for this one.
    this.#parts.dialog.open = false;
  }

  #show(entries: readonly HistoryEntry[], status: string): void {
    const parts = this.#parts!;
    this.#versions = entries;
    parts.status.textContent = status;
    const rows = new Map<string, HTMLElement>();
    for (const entry of entries) {
      const known = this.#rows.get(entry.commit);
      rows.set(entry.commit, known && known.dataset.shown === JSON.stringify(entry) ? known : this.#row(entry));
    }
    // Rows that stay are left where they are, so a focused button keeps its focus.
    for (const [commit, row] of this.#rows) if (rows.get(commit) !== row) row.remove();
    let at: Element | null = parts.list.firstElementChild;
    for (const row of rows.values()) {
      if (row === at) at = row.nextElementSibling;
      else parts.list.insertBefore(row, at);
    }
    this.#rows = rows;
  }

  #row(entry: HistoryEntry): HTMLElement {
    const owner = this.ownerDocument;
    const make = (tag: string, className?: string, text?: string): HTMLElement => {
      const element = owner.createElement(tag);
      if (className) element.className = className;
      if (text !== undefined) element.textContent = text;
      return element;
    };
    const row = make("ui-timeline-item", "molat-history-entry");
    row.dataset.commit = entry.commit;
    row.dataset.shown = JSON.stringify(entry);
    const when = shownDate(entry.date);
    const time = make("time", undefined, when?.text ?? "Unknown date");
    if (when) time.setAttribute("datetime", when.iso);
    const timePart = make("ui-timeline-time", "molat-history-time");
    timePart.append(time);
    row.append(
      make("ui-timeline-marker", "molat-history-marker"),
      make("ui-timeline-connector", "molat-history-connector"),
      make("ui-timeline-title", "molat-history-subject", entry.subject || "(no description)"),
      timePart,
      make("ui-timeline-description", "molat-history-author", authorOf(entry)),
    );
    if (this.#history?.restore) {
      const trigger = make("ui-alert-dialog-trigger") as AlertDialogTrigger;
      trigger.setAttribute("for", this.#parts!.dialog.id);
      // The payload is set before the trigger joins the page, as ui-sdk asks.
      trigger.payload = entry;
      const restore = make("button", "molat-button molat-history-action molat-history-restore", "Restore");
      restore.setAttribute("type", "button");
      restore.setAttribute("aria-label", `Restore the version from ${when?.text ?? "an unknown date"}`);
      trigger.append(restore);
      row.append(trigger);
    }
    if (this.#history?.loadAt) row.append(this.#changesOf(entry, when?.text ?? "an unknown date"));
    return row;
  }

  /** The closed "Changes" part of a row. What changed is loaded when it is first opened, and again after a failure. */
  #changesOf(entry: HistoryEntry, when: string): HTMLElement {
    const root = this.ownerDocument.createElement("ui-collapsible") as CollapsibleElement;
    root.className = "molat-history-changes";
    setMarkup(
      root,
      `<ui-collapsible-trigger><button type="button" class="molat-button molat-history-action molat-history-changes-button" aria-expanded="false">Changes</button></ui-collapsible-trigger>
      <ui-collapsible-panel class="molat-history-changes-panel" hidden><p class="molat-history-changes-status" role="status"></p><ul class="molat-history-changes-list"></ul></ui-collapsible-panel>`,
    );
    root.querySelector("button")!.setAttribute("aria-label", `Changes in the version from ${when}`);
    const status = root.querySelector<HTMLElement>(".molat-history-changes-status")!;
    const list = root.querySelector<HTMLElement>(".molat-history-changes-list")!;
    let isLoaded = false;
    root.addEventListener("openchange", (event) => {
      if (isLoaded || !(event as CustomEvent<{ value: boolean }>).detail.value) return;
      isLoaded = true;
      status.textContent = "Loading changes…";
      this.#loadChanges(entry).then(
        ({ message, changes }) => {
          status.textContent = message;
          list.replaceChildren(...changes.map((change) => this.#changeItem(change)));
        },
        () => {
          isLoaded = false;
          status.textContent = "The changes can't be loaded right now. Close this and open it again to retry.";
        },
      );
    });
    return root;
  }

  async #loadChanges(entry: HistoryEntry): Promise<{ readonly message: string; readonly changes: readonly VersionChange[] }> {
    const history = this.#history!;
    const documentId = this.#documentId!;
    const at = this.#versions.findIndex(({ commit }) => commit === entry.commit);
    const earlier = this.#versions[at + 1];
    // The last one of a full list has versions before it that aren't listed.
    if (!earlier && this.#isListCut) return { message: "This is the oldest version listed, so there is nothing to compare it with.", changes: [] };
    const [older, newer] = await Promise.all([earlier ? history.loadAt!(documentId, earlier.commit) : null, history.loadAt!(documentId, entry.commit)]);
    if (!newer) return { message: "The document was deleted in this version.", changes: [] };
    const found = versionChanges(older?.doc ?? null, newer.doc);
    if (!found) return { message: "This version can't be compared.", changes: [] };
    const more = found.total - found.changes.length;
    const message = found.total === 0 ? "No visible changes." : more > 0 ? `${found.total} changes, the first ${found.changes.length} are listed.` : "";
    return { message, changes: found.changes };
  }

  #changeItem(change: VersionChange): HTMLElement {
    const owner = this.ownerDocument;
    const item = owner.createElement("li");
    item.className = "molat-history-change";
    item.dataset.kind = change.kind;
    const label = owner.createElement("span");
    label.className = "molat-history-change-label";
    label.textContent = `${changeNames[change.kind]} ${change.blockType}`;
    const text = owner.createElement("span");
    text.className = "molat-history-change-text";
    text.append(change.before);
    for (const [tag, part] of [["del", change.removed], ["ins", change.added]] as const) {
      if (part === "") continue;
      const element = owner.createElement(tag);
      element.textContent = part;
      text.append(element);
    }
    text.append(change.after);
    item.append(label, text);
    return item;
  }

  #build(): Parts {
    const dialogId = uniqueId("molat-history-dialog");
    setMarkup(
      this,
      `<section class="molat-history-panel" aria-label="History">
        <div class="molat-history-header">
          <h2 class="molat-history-title">History</h2>
          <ui-button class="molat-history-refresh"><button type="button" class="molat-button molat-history-action">Refresh</button></ui-button>
        </div>
        <p class="molat-history-status"></p>
        <ui-timeline class="molat-history-list" aria-label="Saved versions"></ui-timeline>
        <ui-alert-dialog id="${dialogId}" class="molat-history-dialog" pending-announcement="Restoring">
          <ui-alert-dialog-backdrop class="molat-history-backdrop" hidden></ui-alert-dialog-backdrop>
          <ui-alert-dialog-content class="molat-history-confirm" hidden>
            <ui-alert-dialog-title class="molat-history-confirm-title">Restore this version?</ui-alert-dialog-title>
            <ui-alert-dialog-description class="molat-history-confirm-description"></ui-alert-dialog-description>
            <p class="molat-history-error"></p>
            <div class="molat-history-confirm-actions">
              <ui-alert-dialog-close><button type="button" class="molat-button molat-history-action">Cancel</button></ui-alert-dialog-close>
              <ui-alert-dialog-close action value="confirm" class="molat-history-confirm-restore"><button type="button" class="molat-button molat-history-action">Restore</button></ui-alert-dialog-close>
            </div>
          </ui-alert-dialog-content>
        </ui-alert-dialog>
      </section>`,
    );
    const parts: Parts = {
      status: this.querySelector<HTMLElement>(".molat-history-status")!,
      list: this.querySelector<HTMLElement>(".molat-history-list")!,
      dialog: this.querySelector<AlertDialogElement>("ui-alert-dialog")!,
      description: this.querySelector<HTMLElement>(".molat-history-confirm-description")!,
      error: this.querySelector<HTMLElement>(".molat-history-error")!,
    };
    this.querySelector(".molat-history-refresh")!.addEventListener("action", (event) => (event as ActionEvent).detail.waitUntil(this.refresh()));
    parts.dialog.addEventListener("payloadchange", (event) => {
      const entry = (event as CustomEvent<{ value?: unknown }>).detail.value as HistoryEntry | undefined;
      if (!entry) return;
      const when = shownDate(entry.date)?.text ?? "an unknown date";
      parts.description.textContent = `The document goes back to how it was on ${when}${entry.subject ? ` (“${entry.subject}”)` : ""}. It is saved as a new version, so the versions after it stay in the history.`;
    });
    parts.dialog.addEventListener("openchange", (event) => {
      if ((event as CustomEvent<{ value: boolean }>).detail.value) parts.error.textContent = "";
    });
    this.querySelector(".molat-history-confirm-restore")!.addEventListener("action", (event) => {
      (event as ActionEvent).detail.waitUntil(this.#restore(parts.dialog.api.getPayload() as HistoryEntry | undefined));
    });
    return parts;
  }

  /** Restores the chosen version. Rejects, which keeps the question open, with the reason shown in it. */
  async #restore(entry: HistoryEntry | undefined): Promise<void> {
    const parts = this.#parts!;
    const history = this.#history;
    const documentId = this.#documentId;
    parts.error.textContent = "";
    if (!entry || !history?.restore || !documentId || !this.#versions.some((shown) => shown.commit === entry.commit)) {
      parts.error.textContent = "There is no version to restore.";
      throw new Error("no version to restore");
    }
    const switches = this.#switches;
    // The page may have moved to another document or store while the store worked: then the restore is not this one's.
    const isSwitched = (): boolean => switches !== this.#switches || history !== this.#history || documentId !== this.#documentId;
    let saved: { readonly version: string };
    try {
      saved = await history.restore(documentId, entry.commit, this.#version);
    } catch (error) {
      if (isSwitched()) return;
      parts.error.textContent = restoreFailure(error);
      throw error;
    }
    if (isSwitched()) return;
    this.#version = saved.version;
    const detail: HistoryRestoreDetail = { documentId, commit: entry.commit, version: saved.version };
    this.dispatchEvent(new CustomEvent<HistoryRestoreDetail>(HISTORY_RESTORE_EVENT, { detail, bubbles: true, composed: true }));
    // The question closes now; the new version joins the list when it comes.
    void this.refresh();
  }
}

export interface MolatHistoryPanel {
  addEventListener<K extends keyof MolatHistoryPanelEventMap>(type: K, listener: (this: MolatHistoryPanel, event: MolatHistoryPanelEventMap[K]) => unknown, options?: boolean | AddEventListenerOptions): void;
  addEventListener<K extends keyof HTMLElementEventMap>(type: K, listener: (this: MolatHistoryPanel, event: HTMLElementEventMap[K]) => unknown, options?: boolean | AddEventListenerOptions): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void;
  removeEventListener<K extends keyof MolatHistoryPanelEventMap>(type: K, listener: (this: MolatHistoryPanel, event: MolatHistoryPanelEventMap[K]) => unknown, options?: boolean | EventListenerOptions): void;
  removeEventListener<K extends keyof HTMLElementEventMap>(type: K, listener: (this: MolatHistoryPanel, event: HTMLElementEventMap[K]) => unknown, options?: boolean | EventListenerOptions): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): void;
}

define("molat-history-panel", MolatHistoryPanel);

declare global {
  interface HTMLElementTagNameMap {
    "molat-history-panel": MolatHistoryPanel;
  }
}
