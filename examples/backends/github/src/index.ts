// A page on a GitHub repository: a Markdown file in the editor, and its commits in the history panel.
import { BackendError } from "@molat/backend";
import { createGitHubStore, type GitHubDocumentStore, type GitHubStoreOptions } from "@molat/backend-git/github";
import type { DocumentHistory, MolatHistoryPanel } from "@molat/elements";
import { openPage, type DocumentPage } from "@molat/example-backend-editor";
import type { ConnectOptions, SavedDocument } from "@molat/sync/backend";

/**
 * Each save is a commit, and GitHub limits how many writes a token may make in an hour. Ten seconds after the last
 * edit keeps a day of writing under that, and the history readable.
 */
export const saveAfterMs = 10_000;

export interface GitHubPage extends DocumentPage {
  readonly history: MolatHistoryPanel;
}

export async function openGitHubPage(repository: GitHubStoreOptions, documentId: string, page: GitHubPage, options?: ConnectOptions): Promise<SavedDocument> {
  const documents = createGitHubStore(repository);
  const opened = await openPage({ identity: { actor: repository.actor }, documents }, documentId, page, { saveAfterMs, ...options });
  if (opened.kind !== "saved") throw new TypeError("a backend with documents only opens as a saved document");

  page.history.history = historyOf(documents, opened);
  page.history.documentId = documentId;
  page.history.hidden = false;
  // The restored text is a new commit: load it as any other.
  page.history.addEventListener("molat-history-restore", () => location.reload());

  let status = opened.status;
  opened.onChange(() => {
    const isNewCommit = opened.status === "saved" && status !== "saved";
    status = opened.status;
    if (isNewCommit) void page.history.refresh();
  });
  return opened;
}

/** The history of the open document. Before a restore it saves what was typed, so that is a commit too and can be brought back. */
export function historyOf(documents: GitHubDocumentStore, opened: SavedDocument): DocumentHistory {
  return {
    listHistory: (documentId, options) => documents.listHistory(documentId, options),
    async restore(documentId, commit) {
      await opened.save();
      if (opened.conflict) throw new BackendError("conflict", "someone else changed the document first");
      if (opened.status !== "saved") throw opened.error ?? new BackendError("unavailable", "the last edits are not saved yet");
      const current = await documents.load(documentId);
      return documents.restore(documentId, commit, current?.version ?? null);
    },
  };
}
