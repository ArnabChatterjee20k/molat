// A page on a GitHub repository: a Markdown file in the editor, and its commits in the history panel.
import { BackendError, isBackendError, type DocumentStore } from "@molat/backend";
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
  // What others push to other parts of the text is merged into it, and shown.
  const documents = createGitHubStore({ mergeOutsideEdits: true, ...repository });
  const seen = followingVersion(documents);
  const opened = await openPage({ identity: { actor: repository.actor }, documents: seen.documents }, documentId, page, { saveAfterMs, ...options });
  if (opened.kind !== "saved") throw new TypeError("a backend with documents only opens as a saved document");

  page.history.history = historyOf(documents, opened, seen.version);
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

/**
 * `documents` for a page with one open document, and the version of it that the page shows: the one it opened, then the
 * one each save made. A version someone else pushed since is not it, and a save or restore on the shown version is refused.
 * A save whose answer got lost can have been made all the same: a load that finds its text is that version.
 */
export function followingVersion(documents: GitHubDocumentStore): { readonly documents: DocumentStore; version(documentId: string): string | null } {
  const versions = new Map<string, string>();
  const unanswered = new Map<string, string>();
  return {
    documents: {
      async load(documentId) {
        const loaded = await documents.load(documentId);
        // Otherwise only the load that opened the document put it on the page.
        const isOurSave = loaded !== null && unanswered.get(documentId) === JSON.stringify(loaded.doc);
        if (loaded && (isOurSave || !versions.has(documentId))) versions.set(documentId, loaded.version);
        if (isOurSave) unanswered.delete(documentId);
        return loaded;
      },
      async save(documentId, doc, baseVersion) {
        try {
          const saved = await documents.save(documentId, doc, baseVersion);
          versions.set(documentId, saved.version);
          unanswered.delete(documentId);
          return saved;
        } catch (error) {
          if (isBackendError(error) && (error.kind === "offline" || error.kind === "unavailable")) unanswered.set(documentId, JSON.stringify(doc));
          throw error;
        }
      },
      create: (doc) => documents.create!(doc),
    },
    version: (documentId) => versions.get(documentId) ?? null,
  };
}

/**
 * The history of the open document. Before a restore it saves what was typed, so that is a commit too and can be brought
 * back. The restore goes on top of `versionShown`, so it is refused when someone pushed a version this page hasn't shown.
 */
export function historyOf(documents: GitHubDocumentStore, opened: SavedDocument, versionShown: (documentId: string) => string | null): DocumentHistory {
  const versions: DocumentHistory = {
    listHistory: (documentId, options) => documents.listHistory(documentId, options),
    loadAt: (documentId, commit) => documents.loadAt(documentId, commit),
  };
  if (opened.isReadOnly) return versions;
  return {
    ...versions,
    async restore(documentId, commit) {
      await opened.save();
      if (opened.conflict) throw new BackendError("conflict", "someone else changed the document first");
      if (opened.status !== "saved") {
        // The panel words a backend's own error for people.
        const cause = opened.error?.cause;
        throw isBackendError(cause) ? cause : new BackendError("unavailable", "the last edits are not saved yet");
      }
      return documents.restore(documentId, commit, versionShown(documentId));
    },
  };
}
