import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isBackendError, type BackendError, type BackendErrorKind } from "@molat/backend";
import type { Actor, Block, Doc } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { scrubbedLine } from "../src/git.ts";
import { createGitDocumentStore, type GitLimits } from "../src/index.ts";
import { createTestRepo, editor, paragraphDoc, type TestRepo } from "./test-repo.ts";

const repos: TestRepo[] = [];
function newRepo(options?: { readonly initialCommit?: boolean }): TestRepo {
  const repo = createTestRepo(options);
  repos.push(repo);
  return repo;
}
afterEach(() => {
  for (const repo of repos.splice(0)) repo.remove();
});

function storeFor(repo: TestRepo, actor: Actor = editor, limits?: Partial<GitLimits>) {
  return createGitDocumentStore({ root: repo.root, actor, ...(limits ? { limits } : {}) });
}

async function rejection(promise: Promise<unknown>): Promise<{ readonly kind: BackendErrorKind; readonly message: string }> {
  try {
    await promise;
  } catch (error) {
    if (isBackendError(error)) return { kind: error.kind, message: error.message };
    throw error;
  }
  throw new Error("expected a BackendError, but the call resolved");
}

const withoutIdComments = (markdown: string): string => markdown.replace(/ ?<!-- b:[^>]*-->/g, "").trim();
const vaultNote = "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n";

function commitVault(repo: TestRepo, path: string, content: string): void {
  repo.write(path, content);
  repo.git("add", "--", path);
  repo.git("commit", "--quiet", "-m", `Add ${path}`);
}

function replaceText(doc: Doc, index: number, text: string): Doc {
  const blocks: Block[] = doc.blocks.map((block, at) => (at === index ? { ...block, content: [{ text }] } : block));
  return { blocks };
}

describe("an existing vault file without block ids", () => {
  test("opens, gets ids in one commit on its first save, and later saves touch only the edited block", async () => {
    const repo = newRepo();
    commitVault(repo, "vault/note.md", vaultNote);
    const store = storeFor(repo);

    const opened = await store.load("vault/note");
    expect(opened?.doc.blocks.map((block) => block.type)).toEqual(["heading", "paragraph", "paragraph"]);
    expect(opened?.doc.blocks[0]?.attrs?.level ?? 1).toBe(1);

    const first = await store.save("vault/note", opened!.doc, opened!.version);
    const afterIds = readFileSync(join(repo.root, "vault/note.md"), "utf8");
    expect(afterIds).toContain("<!-- b:");
    expect(withoutIdComments(afterIds)).toBe(withoutIdComments(vaultNote));
    expect(repo.git("log", "--format=%s", "-n", "1")).toBe("Add block ids to vault/note\n");

    const reopened = await store.load("vault/note");
    expect(reopened?.version).toBe(first.version);
    await store.save("vault/note", replaceText(reopened!.doc, 2, "Second paragraph, edited."), first.version);
    expect(repo.git("diff", "--numstat", "HEAD~1", "HEAD")).toBe("1\t1\tvault/note.md\n");
    expect(repo.git("diff", "HEAD~1", "HEAD")).toContain("+Second paragraph, edited. <!-- b:");
  });

  test("a save with no change makes no commit", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("same", paragraphDoc("x"), null);
    const loaded = await store.load("same");
    const before = repo.git("rev-parse", "HEAD");
    expect(await store.save("same", loaded!.doc, version)).toEqual({ version });
    expect(repo.git("rev-parse", "HEAD")).toBe(before);
  });

  test("an edit made outside the editor changes the version, so the next save is a conflict", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("shared", paragraphDoc("mine"), null);
    writeFileSync(join(repo.root, "shared.md"), "edited elsewhere\n");
    expect((await rejection(store.save("shared", paragraphDoc("late"), version))).kind).toBe("conflict");
    expect(readFileSync(join(repo.root, "shared.md"), "utf8")).toBe("edited elsewhere\n");
  });
});

describe("what a save leaves alone", () => {
  test("front matter, a byte-order mark and other files stay as they are, and only the document is committed", async () => {
    const repo = newRepo();
    const frontMatter = "\uFEFF---\ntitle: Plan\ntags: [a, b]\n---\n\n";
    commitVault(repo, "plan.md", `${frontMatter}Hello\n`);
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
    repo.write("assets/pic.png", image);
    repo.write("staged.txt", "staged work\n");
    repo.git("add", "--", "assets/pic.png", "staged.txt");
    const store = storeFor(repo);

    const opened = await store.load("plan");
    expect(JSON.stringify(opened?.doc.blocks)).toContain("Hello");
    expect(JSON.stringify(opened?.doc.blocks)).not.toContain("title");
    await store.save("plan", replaceText(opened!.doc, 0, "Hello, world"), opened!.version);

    expect(readFileSync(join(repo.root, "plan.md"), "utf8").startsWith(frontMatter)).toBe(true);
    expect(repo.git("show", "--name-only", "--format=", "HEAD")).toBe("plan.md\n");
    expect(repo.git("diff", "--cached", "--name-only")).toBe("assets/pic.png\nstaged.txt\n");
    expect(readFileSync(join(repo.root, "assets/pic.png")).equals(image)).toBe(true);
  });

  test("works in a repository with no commits yet", async () => {
    const repo = newRepo({ initialCommit: false });
    const store = storeFor(repo);
    expect(await store.listHistory("first")).toEqual([]);
    const { version } = await store.save("first", paragraphDoc("one"), null);
    expect((await store.load("first"))?.version).toBe(version);
    expect(repo.git("log", "--format=%s")).toBe("Create first\n");
  });

  test("a path that .gitignore ignores is refused, and nothing is left behind", async () => {
    const repo = newRepo();
    commitVault(repo, ".gitignore", "ignored.md\n");
    const store = storeFor(repo);
    expect((await rejection(store.save("ignored", paragraphDoc("x"), null))).kind).toBe("forbidden");
    expect(existsSync(join(repo.root, "ignored.md"))).toBe(false);
  });
});

describe("commit authors and trailers", () => {
  const lastCommit = (repo: TestRepo) => ({
    author: repo.git("log", "-n", "1", "--format=%an <%ae>").trim(),
    committer: repo.git("log", "-n", "1", "--format=%cn <%ce>").trim(),
    message: repo.git("log", "-n", "1", "--format=%B"),
  });

  test("a user is the author, with no model or run trailers", async () => {
    const repo = newRepo();
    await storeFor(repo, { kind: "user", id: "ann", model: "ignored", runId: "ignored" }).save("a", paragraphDoc("x"), null);
    const commit = lastCommit(repo);
    expect(commit.author).toBe("ann <ann@users.molat.invalid>");
    expect(commit.committer).toBe(commit.author);
    expect(commit.message).toContain("Molat-Actor: user:ann");
    expect(commit.message).not.toMatch(/Model:|Run-Id:/);
  });

  test("an agent is the author, and its model and run id are trailers", async () => {
    const repo = newRepo();
    await storeFor(repo, { kind: "agent", id: "writer-bot", model: "model-1", runId: "run-9" }).save("a", paragraphDoc("x"), null);
    const commit = lastCommit(repo);
    expect(commit.author).toBe("writer-bot <writer-bot@agents.molat.invalid>");
    expect(repo.git("log", "-n", "1", "--format=%(trailers:key=Model,valueonly)").trim()).toBe("model-1");
    expect(repo.git("log", "-n", "1", "--format=%(trailers:key=Run-Id,valueonly)").trim()).toBe("run-9");
    expect(commit.message).toContain("Molat-Actor: agent:writer-bot");
  });

  test("an agent without a model or run id adds no empty trailers", async () => {
    const repo = newRepo();
    await storeFor(repo, { kind: "agent", id: "bare" }).save("a", paragraphDoc("x"), null);
    expect(lastCommit(repo).message).not.toMatch(/Model:|Run-Id:/);
  });

  test("the system is the author", async () => {
    const repo = newRepo();
    await storeFor(repo, { kind: "system", id: "autosave" }).save("a", paragraphDoc("x"), null);
    const commit = lastCommit(repo);
    expect(commit.author).toBe("autosave <autosave@system.molat.invalid>");
    expect(commit.message).toContain("Molat-Actor: system:autosave");
  });

  test("an id with address characters or line breaks can't forge another author or trailer", async () => {
    const repo = newRepo();
    const actor: Actor = { kind: "agent", id: "evil <x@y.z>\nAuthor: nobody", model: "m\nRun-Id: forged" };
    await storeFor(repo, actor).save("a", paragraphDoc("x"), null);
    const commit = lastCommit(repo);
    expect(commit.author.split("\n")).toHaveLength(1);
    expect(commit.author).not.toContain("x@y.z>");
    expect(commit.message).not.toMatch(/^Run-Id: forged$/m);
  });

  test("a real address can be given for the author", async () => {
    const repo = newRepo();
    await createGitDocumentStore({ root: repo.root, actor: editor, authorEmail: () => "ann@example.com" }).save("a", paragraphDoc("x"), null);
    expect(lastCommit(repo).author).toBe("ann <ann@example.com>");
  });
});

describe("what a save never runs", () => {
  test("clean, smudge and process filters from the repository's config do not run", async () => {
    const repo = newRepo();
    commitVault(repo, ".gitattributes", "*.md filter=spy\n");
    const marker = join(repo.outside, "filter-ran");
    const command = `touch '${marker}'; cat`;
    repo.git("config", "filter.spy.clean", command);
    repo.git("config", "filter.spy.smudge", command);
    repo.git("config", "filter.spy.process", `touch '${marker}'`);
    repo.git("config", "filter.spy.required", "false");
    const store = storeFor(repo);
    const { version } = await store.save("filtered", paragraphDoc("one"), null);
    await store.save("filtered", paragraphDoc("two"), version);
    expect(existsSync(marker)).toBe(false);
    expect(repo.git("show", "HEAD:filtered.md")).toBe(readFileSync(join(repo.root, "filtered.md"), "utf8"));
    expect(repo.git("log", "--format=%s", "-n", "2")).toBe("Update filtered\nCreate filtered\n");
  });

  test("a required filter does not make the user's index update fail: a recently added .md leaves git status clean", async () => {
    const repo = newRepo();
    commitVault(repo, ".gitattributes", "*.md filter=spy\n");
    repo.git("config", "filter.spy.clean", "cat");
    repo.git("config", "filter.spy.smudge", "cat");
    repo.git("config", "filter.spy.required", "true");
    // A .md whose time is ahead of every index write, so each write re-reads it through the filter (Git's racy-entry check).
    commitVault(repo, "recent.md", "Recent\n");
    const ahead = new Date(Date.now() + 24 * 60 * 60 * 1000);
    utimesSync(join(repo.root, "recent.md"), ahead, ahead);
    repo.git("update-index", "--refresh");
    // In that state, an index write whose required filter has no command fails; the store's must not.
    const blob = repo.git("rev-parse", "HEAD:recent.md").trim();
    expect(() => repo.git("-c", "filter.spy.clean=", "-c", "filter.spy.smudge=", "update-index", "--add", "--cacheinfo", `100644,${blob},probe.md`)).toThrow();
    const notices: string[] = [];
    const store = createGitDocumentStore({ root: repo.root, actor: editor, onIndexNotUpdated: (error) => notices.push(error.message) });
    const { version } = await store.save("filtered", paragraphDoc("one"), null);
    await store.save("filtered", paragraphDoc("two"), version);
    expect(notices).toEqual([]);
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  test("a failure to update the user's index is reported, and the commit stays", async () => {
    const repo = newRepo();
    // A git program whose `update-index` fails when it is not working on a temporary index.
    const wrapper = join(repo.outside, "git-wrapper-index.sh");
    writeFileSync(wrapper, `#!/bin/sh\nfor argument in "$@"; do\n  if [ "$argument" = update-index ] && [ -z "$GIT_INDEX_FILE" ]; then echo "fatal: index is broken" >&2; exit 128; fi\ndone\nexec git "$@"\n`);
    chmodSync(wrapper, 0o755);
    const notices: BackendError[] = [];
    const store = createGitDocumentStore({ root: repo.root, actor: editor, gitPath: wrapper, onIndexNotUpdated: (error) => notices.push(error) });
    const { version } = await store.save("indexed", paragraphDoc("one"), null);
    expect(version).toBe((await store.load("indexed"))?.version);
    expect(repo.git("log", "--format=%s", "-n", "1")).toBe("Create indexed\n");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.kind).toBe("unavailable");
    expect(notices[0]?.message).toContain("the index was not updated");
  });

  test("a locked index is reported without a retry hint, since nothing retries it", async () => {
    const repo = newRepo();
    const wrapper = join(repo.outside, "git-wrapper-lock.sh");
    writeFileSync(wrapper, `#!/bin/sh\nfor argument in "$@"; do\n  if [ "$argument" = update-index ] && [ -z "$GIT_INDEX_FILE" ]; then echo "fatal: Unable to create 'index.lock': File exists." >&2; exit 128; fi\ndone\nexec git "$@"\n`);
    chmodSync(wrapper, 0o755);
    const notices: BackendError[] = [];
    const store = createGitDocumentStore({ root: repo.root, actor: editor, gitPath: wrapper, onIndexNotUpdated: (error) => notices.push(error) });
    await store.save("locked", paragraphDoc("one"), null);
    expect(notices.map((notice) => [notice.kind, notice.retryAfterMs])).toEqual([["unavailable", undefined]]);
  });

  test("a split index in the repository's config leaves no shared index file from the temporary index", async () => {
    const repo = newRepo();
    repo.git("config", "core.splitIndex", "true");
    repo.write("staged.txt", "staged work\n");
    repo.git("add", "--", "staged.txt");
    const sharedIndexFiles = (): string[] => readdirSync(join(repo.root, ".git")).filter((name) => name.startsWith("sharedindex."));
    const before = sharedIndexFiles();
    await storeFor(repo).save("doc", paragraphDoc("x"), null);
    // The user's own index may make a new shared index (and git keeps old ones for days); the temporary one must not add another.
    const own = repo.git("rev-parse", "--shared-index-path").trim().split("/").pop();
    const added = sharedIndexFiles().filter((name) => !before.includes(name) && name !== own);
    expect(added).toEqual([]);
    expect(readdirSync(join(repo.root, ".git")).filter((name) => name.startsWith("molat-"))).toEqual([]);
  });

  test("hooks from the repository do not run", async () => {
    const repo = newRepo();
    const marker = join(repo.outside, "hook-ran");
    for (const name of ["pre-commit", "commit-msg", "prepare-commit-msg", "post-commit", "reference-transaction", "post-index-change"]) {
      const hook = join(repo.root, ".git", "hooks", name);
      writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
      chmodSync(hook, 0o755);
    }
    await storeFor(repo).save("hooked", paragraphDoc("one"), null);
    expect(existsSync(marker)).toBe(false);
    expect(repo.git("log", "--format=%s", "-n", "1")).toBe("Create hooked\n");
  });

  test("a save leaves the user's staged work out of its commit and leaves no temporary index behind", async () => {
    const repo = newRepo();
    repo.write("staged.txt", "staged work\n");
    repo.git("add", "--", "staged.txt");
    await storeFor(repo).save("doc", paragraphDoc("x"), null);
    expect(repo.git("diff", "--cached", "--name-only")).toBe("staged.txt\n");
    expect(repo.git("status", "--porcelain")).toBe("A  staged.txt\n");
    expect(repo.git("show", "--name-only", "--format=", "HEAD")).toBe("doc.md\n");
    expect(readdirSync(join(repo.root, ".git")).filter((name) => name.startsWith("molat-"))).toEqual([]);
    expect(existsSync(join(repo.root, ".git", "index.lock"))).toBe(false);
  });
});

describe("a save that equals HEAD while the file was edited outside", () => {
  test("succeeds without an empty commit, and puts the committed content back", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("note", paragraphDoc("committed"), null);
    const head = repo.git("rev-parse", "HEAD");
    const committed = readFileSync(join(repo.root, "note.md"), "utf8");
    writeFileSync(join(repo.root, "note.md"), committed.replace("committed", "edited elsewhere"));
    const edited = await store.load("note");
    expect(edited?.version).not.toBe(version);

    expect(await store.save("note", paragraphDoc("committed"), edited!.version)).toEqual({ version });
    expect(repo.git("rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(repo.root, "note.md"), "utf8")).toBe(committed);
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  test("restoring to HEAD in the same state succeeds the same way", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("note", paragraphDoc("committed"), null);
    const head = repo.git("rev-parse", "HEAD").trim();
    writeFileSync(join(repo.root, "note.md"), "edited elsewhere\n");
    const edited = await store.load("note");

    expect(await store.restore("note", head, edited!.version)).toEqual({ version });
    expect(repo.git("rev-parse", "HEAD").trim()).toBe(head);
    expect(repo.git("status", "--porcelain")).toBe("");
  });
});

describe("history", () => {
  test("lists commits that touched the document, reads old versions, and restores one as a new commit", async () => {
    const repo = newRepo();
    const agent: Actor = { kind: "agent", id: "bot", model: "m-2", runId: "r-3" };
    const first = await storeFor(repo).save("log", paragraphDoc("one"), null);
    const second = await storeFor(repo, agent).save("log", paragraphDoc("two"), first.version);
    await storeFor(repo).save("other", paragraphDoc("unrelated"), null);
    const store = storeFor(repo);
    const third = await store.save("log", paragraphDoc("three"), second.version);

    const history = await store.listHistory("log");
    expect(history.map((entry) => entry.subject)).toEqual(["Update log", "Update log", "Create log"]);
    expect(history[1]?.actor).toEqual(agent);
    expect(history[0]?.actor).toEqual(editor);
    expect(history[0]?.authorName).toBe("ann");
    expect(await store.listHistory("log", { limit: 1 })).toHaveLength(1);

    const oldest = await store.loadAt("log", history[2]!.commit);
    expect(oldest?.version).toBe(first.version);
    expect(JSON.stringify(oldest?.doc.blocks)).toContain("one");
    expect(await store.loadAt("log", "0".repeat(40))).toBeNull();
    expect(await store.loadAt("other", history[2]!.commit)).toBeNull();
    expect((await rejection(store.loadAt("log", "--output=x"))).kind).toBe("invalid");
    expect((await rejection(store.loadAt("log", "HEAD"))).kind).toBe("invalid");

    const restored = await store.restore("log", history[2]!.commit, third.version);
    expect(restored.version).toBe(first.version);
    expect(repo.git("log", "-n", "1", "--format=%s")).toMatch(/^Restore log to [0-9a-f]{8}\n$/);
    expect((await store.listHistory("log")).length).toBe(4);
    expect((await rejection(store.restore("log", history[2]!.commit, second.version))).kind).toBe("conflict");
  });
});

describe("paths", () => {
  const unsafeIds = ["", "..", "../outside", "a/../../outside", "/etc/passwd", "C:/x", "a\\b", "a//b", "./a", "a/./b", ".git/config", "A/.GIT/x", ".molat-x", "a\u0000b", "line\nbreak", " pad", "dot.", "x".repeat(600), ".GIT", "a/.Git/x", "git~1", "GIT~1/x", "a/Git~1", ".git...", "git~1.", ".g\u200cit", "\ufeff.git", ".git\u200f", "\u202a.GiT/x"];

  test("an id that could leave the workspace or reach .git is refused, for every call, and nothing is written", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const head = repo.git("rev-parse", "HEAD");
    for (const id of unsafeIds) {
      expect((await rejection(store.load(id))).kind).toBe("invalid");
      expect((await rejection(store.save(id, paragraphDoc("x"), null))).kind).toBe("invalid");
      expect((await rejection(store.listHistory(id))).kind).toBe("invalid");
      expect((await rejection(store.loadAt(id, "0".repeat(40)))).kind).toBe("invalid");
    }
    expect((await rejection(store.load(42 as unknown as string))).kind).toBe("invalid");
    expect(existsSync(join(repo.outside, "outside.md"))).toBe(false);
    expect(repo.git("rev-parse", "HEAD")).toBe(head);
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  test("an id that starts with a dash is saved, loaded, listed and restored like any other", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const first = await store.save("-dash", paragraphDoc("one"), null);
    const nested = await store.save("-d/-e", paragraphDoc("two"), null);
    expect((await store.load("-dash"))?.version).toBe(first.version);
    expect((await store.load("-d/-e"))?.version).toBe(nested.version);
    const second = await store.save("-dash", paragraphDoc("three"), first.version);
    const history = await store.listHistory("-dash");
    expect(history.map((entry) => entry.subject)).toEqual(["Update -dash", "Create -dash"]);
    expect((await store.loadAt("-dash", history[1]!.commit))?.version).toBe(first.version);
    expect((await store.restore("-dash", history[1]!.commit, second.version)).version).toBe(first.version);
    expect(repo.git("ls-files")).toBe("-d/-e.md\n-dash.md\nREADME.md\n");
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  test("a folder that is a symbolic link out of the workspace is refused, and nothing is written through it", async () => {
    const repo = newRepo();
    writeFileSync(join(repo.outside, "secret.md"), "secret\n");
    symlinkSync(repo.outside, join(repo.root, "escape"));
    const store = storeFor(repo);
    expect((await rejection(store.load("escape/secret"))).kind).toBe("forbidden");
    expect((await rejection(store.save("escape/new", paragraphDoc("x"), null))).kind).toBe("forbidden");
    expect((await rejection(store.save("escape/secret", paragraphDoc("x"), "0"))).kind).toBe("forbidden");
    expect(existsSync(join(repo.outside, "new.md"))).toBe(false);
    expect(readFileSync(join(repo.outside, "secret.md"), "utf8")).toBe("secret\n");
  });

  test("a file that is a symbolic link is refused, even inside the workspace", async () => {
    const repo = newRepo();
    writeFileSync(join(repo.outside, "target.md"), "outside\n");
    symlinkSync(join(repo.outside, "target.md"), join(repo.root, "link.md"));
    symlinkSync(join(repo.root, "README.md"), join(repo.root, "inside.md"));
    const store = storeFor(repo);
    for (const id of ["link", "inside"]) {
      expect((await rejection(store.load(id))).kind).toBe("forbidden");
      expect((await rejection(store.save(id, paragraphDoc("x"), null))).kind).toBe("forbidden");
    }
    expect(readFileSync(join(repo.outside, "target.md"), "utf8")).toBe("outside\n");
  });

  test("a folder named like a document, and a path under a file, are refused as invalid", async () => {
    const repo = newRepo();
    mkdirSync(join(repo.root, "dir.md"));
    const store = storeFor(repo);
    expect((await rejection(store.load("dir"))).kind).toBe("invalid");
    expect((await rejection(store.save("README.md/child", paragraphDoc("x"), null))).kind).toBe("invalid");
  });
});

describe("limits", () => {
  test("a document over the file cap is refused on save, and a file over it is refused on load", async () => {
    const repo = newRepo();
    const store = storeFor(repo, editor, { maxFileBytes: 512 });
    const head = repo.git("rev-parse", "HEAD");
    expect((await rejection(store.save("big", paragraphDoc("x".repeat(2000)), null))).kind).toBe("too-large");
    expect(existsSync(join(repo.root, "big.md"))).toBe(false);
    expect(repo.git("rev-parse", "HEAD")).toBe(head);
    writeFileSync(join(repo.root, "huge.md"), "y".repeat(2000));
    expect((await rejection(store.load("huge"))).kind).toBe("too-large");
    expect((await rejection(store.save("huge", paragraphDoc("x"), "0"))).kind).toBe("too-large");
  });

  test("a document saved under the Markdown work limit loads again, and one over it is refused at save", async () => {
    const repo = newRepo();
    const store = storeFor(repo, editor, { maxMarkdownWork: 150_000 });
    const paragraphs = (count: number): Doc => ({ blocks: Array.from({ length: count }, (_, i) => ({ id: `p${i}`, type: "paragraph", content: [{ text: "Short line." }] })) });
    // About 55 work per short paragraph with its id comment: 2500 is 137k, 3400 is 187k.
    const saved = await store.save("under", paragraphs(2_500), null);
    expect((await store.load("under"))?.doc.blocks).toHaveLength(2_500);
    expect(saved.version).toBeTruthy();
    expect((await rejection(store.save("over", paragraphs(3_400), null))).kind).toBe("too-large");
    expect(existsSync(join(repo.root, "over.md"))).toBe(false);
  });

  test("a document nested too deeply to load again is refused at save, and every deep document that saves loads", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const quotes = (depth: number): Doc => {
      let block: Block = { id: "leaf", type: "paragraph", content: [{ text: "deep" }] };
      for (let level = 0; level < depth; level++) block = { id: `q${level}`, type: "blockquote", children: [block] };
      return { blocks: [block] };
    };
    const lists = (depth: number): Doc => {
      let block: Block = { id: "leaf", type: "paragraph", content: [{ text: "deep" }] };
      for (let level = 0; level < depth; level += 2) block = { id: `l${level}`, type: "bullet_list", children: [{ id: `i${level}`, type: "list_item", children: [block] }] };
      return { blocks: [block] };
    };
    const tooDeep = await rejection(store.save("quotes-150", quotes(150), null));
    expect(tooDeep.kind).toBe("too-large");
    expect(existsSync(join(repo.root, "quotes-150.md"))).toBe(false);
    for (const [name, make] of [["quotes", quotes], ["lists", lists]] as const) {
      for (const depth of [20, 49, 50, 51, 98, 99, 100, 101, 150]) {
        const id = `${name}-${depth}`;
        let saved = true;
        try {
          await store.save(id, make(depth), null);
        } catch (error) {
          if (!isBackendError(error)) throw error;
          saved = false;
          expect(["too-large", "invalid"]).toContain(error.kind);
          expect(existsSync(join(repo.root, `${id}.md`))).toBe(false);
        }
        if (saved) expect((await store.load(id))?.doc.blocks).toHaveLength(1);
      }
    }
  });

  test("a file over the Markdown work limit is refused on load as too-large", async () => {
    const repo = newRepo();
    const store = storeFor(repo, editor, { maxMarkdownWork: 5_000 });
    writeFileSync(join(repo.root, "dense.md"), "*a ".repeat(5_000));
    expect((await rejection(store.load("dense"))).kind).toBe("too-large");
  });

  test("a file nested too deeply is refused on load as too-large, the same as a save of it", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    writeFileSync(join(repo.root, "deep.md"), `${">".repeat(2_000)} x\n`);
    expect((await rejection(store.load("deep"))).kind).toBe("too-large");
  });

  test("a workspace at its file count can change its documents but not add one", async () => {
    const repo = newRepo();
    const store = storeFor(repo, editor, { maxFiles: 2 });
    const first = await store.save("one", paragraphDoc("a"), null);
    expect((await rejection(store.save("two", paragraphDoc("b"), null))).kind).toBe("too-large");
    expect(existsSync(join(repo.root, "two.md"))).toBe(false);
    await store.save("one", paragraphDoc("changed"), first.version);
  });

  test("a save that would take the workspace over its total bytes is refused", async () => {
    const repo = newRepo();
    const store = storeFor(repo, editor, { maxTotalBytes: 300 });
    await store.save("small", paragraphDoc("a"), null);
    expect((await rejection(store.save("large", paragraphDoc("x".repeat(400)), null))).kind).toBe("too-large");
    expect(existsSync(join(repo.root, "large.md"))).toBe(false);
  });

  test("limits must be positive integers", () => {
    const repo = newRepo();
    expect(() => storeFor(repo, editor, { maxFiles: 0 })).toThrow(RangeError);
  });
});

describe("failures", () => {
  test("a folder that is not a repository is unavailable", async () => {
    const repo = newRepo();
    const store = createGitDocumentStore({ root: repo.outside, actor: editor });
    expect((await rejection(store.load("x"))).kind).toBe("unavailable");
  });

  test("a missing folder and a missing git program are unavailable, and the message holds no environment value", async () => {
    const repo = newRepo();
    process.env.MOLAT_TEST_SECRET = "s3cr3t-token-value";
    try {
      const noFolder = createGitDocumentStore({ root: join(repo.outside, "missing"), actor: editor });
      const noGit = createGitDocumentStore({ root: repo.root, actor: editor, gitPath: join(repo.outside, "no-such-git") });
      for (const result of [await rejection(noFolder.load("x")), await rejection(noGit.save("x", paragraphDoc("x"), null))]) {
        expect(result.kind).toBe("unavailable");
        expect(result.message).not.toContain("s3cr3t");
      }
    } finally {
      delete process.env.MOLAT_TEST_SECRET;
    }
  });

  test("error text drops credentials in URLs and keeps one short line", () => {
    expect(scrubbedLine("fatal: unable to access 'https://user:token@example.com/r.git/': nope\nsecond line")).toBe("fatal: unable to access 'https://***@example.com/r.git/': nope");
    expect(scrubbedLine("x".repeat(1000))).toHaveLength(200);
  });
});

describe("hostile files", () => {
  // Sizes are what the Markdown reader handles within the CI budget; the file cap bounds everything larger.
  const hostile: Record<string, string> = {
    "unclosed emphasis": "*a ".repeat(10_000),
    "unclosed underscores": "_a ".repeat(10_000),
    "unclosed comments": "<!--".repeat(30_000),
    "unmatched brackets": "[".repeat(20_000),
    "unmatched links": "[a](".repeat(3_000),
    "deep quotes": "> ".repeat(100_000) + "x",
    "unclosed block openers": "<!-- block:callout -->\n\n".repeat(3_000),
  };

  test.each(Object.entries(hostile))("%s reads within the time budget, as a document or as a BackendError", async (name, text) => {
    const repo = newRepo();
    const store = storeFor(repo);
    writeFileSync(join(repo.root, "hostile.md"), text);
    const outcome = async () => {
      try {
        return (await store.load("hostile")) === null ? "missing" : "loaded";
      } catch (error) {
        if (isBackendError(error) && ["too-large", "invalid"].includes(error.kind)) return error.kind;
        throw error;
      }
    };
    await outcome();
    let elapsed = Number.POSITIVE_INFINITY;
    let result = "";
    for (let run = 0; run < 2; run++) {
      const start = performance.now();
      result = await outcome();
      elapsed = Math.min(elapsed, performance.now() - start);
    }
    expect(result, name).not.toBe("missing");
    expect(elapsed, `${name} took ${Math.round(elapsed)} ms`).toBeLessThan(timeBudgetMs());
  });

  test("a file over the cap is refused before it is parsed", async () => {
    const repo = newRepo();
    const store = storeFor(repo, editor, { maxFileBytes: 100_000 });
    writeFileSync(join(repo.root, "hostile.md"), "*a ".repeat(100_000));
    expect((await rejection(store.load("hostile"))).kind).toBe("too-large");
  });
});

describe("concurrent saves", () => {
  test("a file changed by another process after the first read is a conflict, and the other edit stays", async () => {
    const repo = newRepo();
    const { version } = await storeFor(repo).save("race-file", paragraphDoc("base"), null);
    // A git program that edits the file while the store is counting the workspace's files, after the store has read it.
    const wrapper = join(repo.outside, "git-wrapper.sh");
    writeFileSync(wrapper, `#!/bin/sh\nfor argument in "$@"; do\n  if [ "$argument" = ls-files ]; then printf 'changed by another process\\n' > '${join(repo.root, "race-file.md")}'; fi\ndone\nexec git "$@"\n`);
    chmodSync(wrapper, 0o755);
    const store = createGitDocumentStore({ root: repo.root, actor: editor, gitPath: wrapper });
    expect((await rejection(store.save("race-file", paragraphDoc("mine"), version))).kind).toBe("conflict");
    expect(readFileSync(join(repo.root, "race-file.md"), "utf8")).toBe("changed by another process\n");
    expect(repo.git("log", "--format=%s", "--", "race-file.md")).toBe("Create race-file\n");
  });

  test("another process moving the branch between commit-tree and update-ref is unavailable with a retry hint; its commit stays and the file is put back", async () => {
    const repo = newRepo();
    const { version } = await storeFor(repo).save("moved", paragraphDoc("base"), null);
    const before = readFileSync(join(repo.root, "moved.md"), "utf8");
    // A git program that makes a plain commit when the store runs `commit-tree`, so the branch moves before `update-ref`.
    const wrapper = join(repo.outside, "git-wrapper-branch.sh");
    writeFileSync(wrapper, `#!/bin/sh\nfor argument in "$@"; do\n  if [ "$argument" = commit-tree ]; then git commit --quiet --allow-empty -m "made by another process"; fi\ndone\nexec git "$@"\n`);
    chmodSync(wrapper, 0o755);
    const store = createGitDocumentStore({ root: repo.root, actor: editor, gitPath: wrapper });
    let failure: unknown;
    try {
      await store.save("moved", paragraphDoc("mine"), version);
    } catch (error) {
      failure = error;
    }
    expect(isBackendError(failure)).toBe(true);
    expect((failure as BackendError).kind).toBe("unavailable");
    expect((failure as BackendError).retryAfterMs).toBe(250);
    expect(repo.git("log", "--format=%s", "-n", "1")).toBe("made by another process\n");
    expect(repo.git("log", "--format=%s")).not.toContain("Update moved");
    expect(readFileSync(join(repo.root, "moved.md"), "utf8")).toBe(before);
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  test("two stores saving on the same version: one wins, the other gets a conflict, and the history has one commit for it", async () => {
    const repo = newRepo();
    const first = storeFor(repo, { kind: "user", id: "ann" });
    const second = storeFor(repo, { kind: "user", id: "bo" });
    const { version } = await first.save("race", paragraphDoc("base"), null);
    const outcomes = await Promise.allSettled([first.save("race", paragraphDoc("ann"), version), second.save("race", paragraphDoc("bo"), version)]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(repo.git("log", "--format=%s", "--", "race.md").trim().split("\n")).toHaveLength(2);
  });
});
