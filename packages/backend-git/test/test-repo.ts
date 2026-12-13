// A throwaway Git repository for tests. The identity is set in the repository, never globally.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Actor, Doc } from "@molat/engine";

export interface TestRepo {
  /** The working tree, with links resolved. */
  readonly root: string;
  /** A folder next to the working tree, for files that must stay untouched. */
  readonly outside: string;
  git(...args: string[]): string;
  write(path: string, content: string | Uint8Array): void;
  remove(): void;
}

export function createTestRepo(options: { readonly initialCommit?: boolean } = {}): TestRepo {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "molat-git-")));
  const root = join(parent, "work");
  const outside = join(parent, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  git("init", "--quiet");
  git("config", "user.name", "Test Setup");
  git("config", "user.email", "setup@example.invalid");
  git("config", "commit.gpgsign", "false");
  const repo: TestRepo = {
    root,
    outside,
    git,
    write(path, content) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    },
    remove() {
      rmSync(parent, { recursive: true, force: true });
    },
  };
  if (options.initialCommit !== false) {
    repo.write("README.md", "Notes\n");
    git("add", "--", "README.md");
    git("commit", "--quiet", "-m", "Start the vault");
  }
  return repo;
}

export const editor: Actor = { kind: "user", id: "ann" };

export function paragraphDoc(text: string, id = "b1"): Doc {
  return { blocks: [{ id, type: "paragraph", content: [{ text }] }] };
}
