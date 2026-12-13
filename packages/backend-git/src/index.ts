// A DocumentStore over a local Git working tree: one Markdown file per document, one commit per save.
export {
  createGitDocumentStore,
  defaultGitLimits,
  type GitDocumentStore,
  type GitDocumentStoreOptions,
  type GitHistoryEntry,
  type GitLimits,
} from "./store.ts";
