// The conformance kit's DocumentStore rules against the GitHub store, with the API answered by an in-memory fake at the HTTP level.
import { describeDocumentStore } from "@molat/backend-conformance";
import { createGitHubStore } from "../src/index.ts";
import { createFakeGitHub } from "./github-fake.ts";
import { editor } from "./test-repo.ts";

const github = createFakeGitHub();

describeDocumentStore(
  "backend-git (GitHub)",
  {
    open: () => createGitHubStore({ owner: github.owner, repo: github.repo, branch: github.branch, folder: "vault", token: github.token, actor: editor, fetch: github.fetch }),
    // The repository holds everything: a restart is a new store over the same repository.
    restart: async () => undefined,
  },
  { timeoutMs: 10_000 },
);
