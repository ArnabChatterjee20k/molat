// The conformance kit's DocumentStore rules against a store over a real Git repository.
import { describeDocumentStore } from "@molat/backend-conformance";
import { afterAll } from "vitest";
import { createGitDocumentStore } from "../src/index.ts";
import { createTestRepo, editor } from "./test-repo.ts";

const repo = createTestRepo();
afterAll(() => repo.remove());

describeDocumentStore(
  "backend-git",
  {
    open: () => createGitDocumentStore({ root: repo.root, actor: editor }),
    // The store keeps nothing in memory: every save is a commit on disk, so a restart is a new store over the same folder.
    restart: async () => undefined,
  },
  { timeoutMs: 10_000 },
);
