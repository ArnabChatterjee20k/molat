// A DocumentStore over a local Git working tree, or over the GitHub API: one Markdown file per document, one commit per save.
export {
  createGitDocumentStore,
  defaultGitLimits,
  type GitDocumentStore,
  type GitDocumentStoreOptions,
  type GitHistoryEntry,
  type GitLimits,
  type GitSaveResult,
  type SaveMerge,
} from "./store.ts";
export { mergeByBlock, type BlockConflict, type BlockConflictKind, type BlockMerge } from "./merge-blocks.ts";
// The same store over the GitHub REST API.
export {
  createGitHubStore,
  defaultGitHubLimits,
  type GitHubDocumentStore,
  type GitHubLimits,
  type GitHubStoreOptions,
} from "./github-store.ts";
