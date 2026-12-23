// A page around connectBackend: the toolbar, the sync status, who else is here, and the choice after a save conflict.
import type { Backend } from "@molat/backend";
import type { MolatEditor, MolatSyncStatus, MolatToolbar } from "@molat/elements";
import { connectBackend, type ConnectedDocument, type ConnectOptions } from "@molat/sync/backend";

/** The parts of the page this fills in. */
export interface DocumentPage {
  readonly editor: MolatEditor;
  readonly toolbar: MolatToolbar;
  readonly syncStatus: MolatSyncStatus;
  /** One line about the document, such as "saved". */
  readonly status: HTMLElement;
  readonly people: HTMLElement;
  /** Shown after someone else saved first. It holds the three parts below. */
  readonly conflict: HTMLElement;
  readonly conflictText: HTMLElement;
  readonly openTheirs: HTMLElement;
  readonly replaceTheirs: HTMLElement;
}

export async function openPage(backend: Backend, documentId: string, page: DocumentPage, options?: ConnectOptions): Promise<ConnectedDocument> {
  const opened = await connectBackend(backend, documentId, page.editor, options);
  page.toolbar.controller = opened.editor;

  const showState = (): void => {
    if (opened.kind === "realtime") {
      page.status.textContent = opened.status;
      page.people.textContent = opened.peers.map(({ name, caret }) => (caret ? `${name} at ${caret.blockId}:${caret.offset}` : name)).join(", ");
    } else if (opened.kind === "saved") {
      page.status.textContent = opened.isReadOnly ? "read-only" : opened.status;
      page.conflict.hidden = opened.conflict === null;
      const draftId = opened.conflict?.draftId;
      page.conflictText.textContent = draftId ? `Someone else changed this document. Your version is kept as ${draftId}.` : "Someone else changed this document. Your version is only in this page.";
    } else {
      page.status.textContent = opened.error ? opened.error.message : "kept in this browser";
    }
  };
  opened.onChange(showState);
  showState();

  if (opened.kind === "realtime") {
    page.syncStatus.provider = opened;
    page.syncStatus.hidden = false;
    // Someone's caret moves with the text, so an edit can change it too.
    opened.editor.subscribe(showState);
  }
  if (opened.kind === "saved") {
    page.openTheirs.addEventListener("click", async () => {
      // Without a draft, this version is given up for theirs.
      if (opened.conflict?.draftId === null) await opened.discard();
      location.reload();
    });
    page.replaceTheirs.addEventListener("click", () => {
      opened.replaceTheirs().catch((error: unknown) => void (page.status.textContent = `error: ${String(error)}`));
    });
    addEventListener("beforeunload", (event) => {
      if (opened.status !== "saved") event.preventDefault();
    });
  }
  return opened;
}
