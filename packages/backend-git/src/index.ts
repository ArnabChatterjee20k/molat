// A DocumentStore over a local Git working tree, or over the GitHub API: one Markdown file per document, one commit per save.
export {
  createGitDocumentStore,
  defaultGitLimits,
  type GitDocumentStore,
  type GitDocumentStoreOptions,
  type GitLimits,
} from "./store.ts";
export * from "./github.ts";
