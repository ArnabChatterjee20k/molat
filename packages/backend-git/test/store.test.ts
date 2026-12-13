import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isBackendError, type BackendErrorKind } from "@molat/backend";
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
    expect(opened?.doc.blocks[0]?.attrs).toEqual({ level: 1 });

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
  const unsafeIds = ["", "..", "../outside", "a/../../outside", "/etc/passwd", "C:/x", "a\\b", "a//b", "./a", "a/./b", ".git/config", "A/.GIT/x", ".molat-x", "a\u0000b", "line\nbreak", " pad", "dot.", "x".repeat(600)];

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
    "unmatched brackets": "[".repeat(100_000),
    "unmatched links": "[a](".repeat(10_000),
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
