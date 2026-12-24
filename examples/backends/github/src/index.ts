// A page on a GitHub repository: a Markdown file in the editor, its commits in the history panel, and its branch with the pull request for it.
import { BackendError, isBackendError, type DocumentStore } from "@molat/backend";
import { createGitHubStore, type GitHubDocumentStore, type GitHubStoreOptions } from "@molat/backend-git/github";
import type { DocumentBranch, DocumentHistory, MolatBranchBar, MolatHistoryPanel } from "@molat/elements";
import { openPage, type DocumentPage } from "@molat/example-backend-editor";
import type { ConnectOptions, SavedDocument } from "@molat/sync/backend";

/**
 * Each save is a commit, and GitHub limits how many writes a token may make in an hour. Ten seconds after the last
 * edit keeps a day of writing under that, and the history readable.
 */
export const saveAfterMs = 10_000;

/** The page's parts for a document on a branch. */
export interface BranchPage extends DocumentPage {
  readonly branch: MolatBranchBar;
  /** Opens the document again, on this branch. */
  openBranch(name: string): void;
}

export interface GitHubPage extends BranchPage {
  readonly history: MolatHistoryPanel;
}

export interface Repository extends GitHubStoreOptions {
  /** The branch others read: branches start from it, and changes are proposed to it. Default `main`. */
  readonly mainBranch?: string;
}

export async function openGitHubPage(repository: Repository, documentId: string, page: GitHubPage, options?: ConnectOptions): Promise<SavedDocument> {
  // What others push to other parts of the text is merged into it, and shown.
  const storeOn = (branch: string): GitHubDocumentStore => createGitHubStore({ mergeOutsideEdits: true, ...repository, branch });
  const documents = storeOn(repository.branch);
  const seen = followingVersion(documents);
  const opened = await openPage({ identity: { actor: repository.actor }, documents: seen.documents }, documentId, page, { saveAfterMs, ...options });
  if (opened.kind !== "saved") throw new TypeError("a backend with documents only opens as a saved document");

  page.history.history = historyOf(documents, opened, seen.version);
  page.history.documentId = documentId;
  page.history.hidden = false;
  // The restored text is a new commit: load it as any other.
  page.history.addEventListener("molat-history-restore", () => location.reload());

  showBranch(page, documentId, opened, { name: repository.branch, into: repository.mainBranch ?? "main", person: repository.actor.id, storeOn, versionShown: seen.version });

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
export function followingVersion(documents: DocumentStore): { readonly documents: DocumentStore; version(documentId: string): string | null } {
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
      await saveAll(opened);
      return documents.restore(documentId, commit, versionShown(documentId));
    },
  };
}

/** Saves what was typed, or rejects with the reason it isn't saved. The elements word a backend's own error for people. */
async function saveAll(opened: SavedDocument): Promise<void> {
  await opened.save();
  if (opened.conflict) throw new BackendError("conflict", "someone else changed the document first");
  if (opened.status === "saved") return;
  const cause = opened.error?.cause;
  throw isBackendError(cause) ? cause : new BackendError("unavailable", "the last edits are not saved yet");
}

/** The part of the GitHub store that `branchOf` uses, for one branch. */
export type BranchStore = DocumentStore & Pick<GitHubDocumentStore, "startBranch" | "openPullRequest">;

export interface OpenedBranch {
  /** The branch the document was opened on. */
  readonly name: string;
  readonly into: string;
  /** Who writes, for the name offered for a branch. */
  readonly person: string;
  storeOn(branch: string): BranchStore;
  versionShown(documentId: string): string | null;
}

/** Fills in the branch bar, and says what to do when the branch turns out to be protected. */
export function showBranch(page: BranchPage, documentId: string, opened: SavedDocument, on: OpenedBranch): void {
  const branch = branchOf(page, documentId, opened, on);
  page.branch.branch = branch;
  opened.onChange(() => {
    if (opened.isReadOnly && branch.start) page.status.textContent = `not saved: ${on.name} doesn't take your changes. Start a branch to keep them.`;
  });
}

/**
 * The branch of the open document. Starting one takes along the text that isn't saved, such as what a protected branch
 * refused: it is saved on the new branch first, and only then given up here. If that fails, the page stays as it is.
 */
export function branchOf(page: Pick<BranchPage, "editor" | "openBranch">, documentId: string, opened: SavedDocument, on: OpenedBranch): DocumentBranch {
  const { name, into } = on;
  if (opened.isReadOnly) return { name, into };
  return {
    name,
    into,
    suggestedName: [on.person, documentId].map((part) => part.replace(/[^\p{L}\p{N}_]+/gu, "-").replace(/^-|-$/g, "")).filter((part) => part !== "").join("/"),
    async start(newName) {
      await opened.save();
      if (opened.conflict) throw new BackendError("conflict", "someone else changed the document first");
      let documents: BranchStore;
      try {
        documents = on.storeOn(newName);
      } catch (cause) {
        throw new BackendError("invalid", "the branch's name is not valid", { cause });
      }
      await documents.startBranch(into);
      if (opened.status !== "saved") {
        const wasLocked = page.editor.isLocked;
        // What is typed after this would be left behind.
        page.editor.isLocked = true;
        try {
          const { doc } = opened.editor;
          await documents.save(documentId, doc, on.versionShown(documentId));
          if (opened.editor.doc !== doc) throw new BackendError("unavailable", "the document changed while it was saved");
        } catch (error) {
          page.editor.isLocked = wasLocked;
          throw error;
        }
        await opened.discard();
      }
      page.openBranch(newName);
    },
    async propose(title) {
      await saveAll(opened);
      return on.storeOn(name).openPullRequest(into, { title });
    },
  };
}
