// A stand-in for a GitHub repository, for the playground: branches of documents kept in this tab, a `main` that takes no
// saves, and pull requests that are only a number.
import { BackendError, type LoadedDocument } from "@molat/backend";
import type { Doc } from "@molat/engine";
import type { BranchStore } from "@molat/example-backend-github";

type Branch = Record<string, LoadedDocument>;
interface Repository {
  readonly branches: Record<string, Branch>;
  /** The branch each open pull request is for; its number is its place here, from 1. */
  readonly pullRequests: string[];
}

const storageKey = "stand-in-repository";

/** The repository's store for one branch. Every document `main` is asked for starts as `first`. */
export function standInRepository(first: Doc): (branch: string) => BranchStore {
  const repository: Repository = JSON.parse(sessionStorage.getItem(storageKey) ?? "null") ?? { branches: { main: {} }, pullRequests: [] };
  const keep = (): void => sessionStorage.setItem(storageKey, JSON.stringify(repository));

  return (name) => {
    const branch = (): Branch => {
      if (!Object.hasOwn(repository.branches, name)) throw new BackendError("not-found", "there is no such branch");
      return repository.branches[name]!;
    };
    return {
      async load(documentId) {
        return (branch()[documentId] ??= { doc: first, version: "1" });
      },
      async save(documentId, doc, baseVersion) {
        if (name === "main") throw new BackendError("forbidden", "main is protected");
        const current = branch()[documentId];
        if ((current?.version ?? null) !== baseVersion) throw new BackendError("conflict", "the document changed since it was loaded");
        const version = String(Number(baseVersion) + 1);
        branch()[documentId] = { doc, version };
        keep();
        return { version };
      },
      async startBranch(from) {
        if (/[~^:?*[\\]|\.\./.test(name)) throw new BackendError("invalid", "not a branch name");
        if (Object.hasOwn(repository.branches, name)) return { isNew: false };
        repository.branches[name] = { ...repository.branches[from] };
        keep();
        return { isNew: true };
      },
      async openPullRequest(into) {
        if (JSON.stringify(branch()) === JSON.stringify(repository.branches[into])) throw new BackendError("invalid", "the branch has no commits to propose");
        const isNew = !repository.pullRequests.includes(name);
        if (isNew) repository.pullRequests.push(name);
        keep();
        const number = repository.pullRequests.indexOf(name) + 1;
        return { number, url: `https://example.com/pull/${number}`, isNew };
      },
    };
  };
}
