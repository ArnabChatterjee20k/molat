// The GitHub store and the block merge, without the local store: nothing here needs Node, so a browser can import it.
export { mergeByBlock, type BlockConflict, type BlockConflictKind, type BlockMerge } from "./merge-blocks.ts";
export type { GitHistoryEntry, GitSaveResult, SaveMerge } from "./saved-version.ts";
export {
  createGitHubStore,
  defaultGitHubLimits,
  type GitHubDocumentStore,
  type GitHubLimits,
  type GitHubPullRequest,
  type GitHubStoreOptions,
} from "./github-store.ts";
