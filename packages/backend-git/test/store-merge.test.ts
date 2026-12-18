import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isBackendError, type BackendErrorKind } from "@molat/backend";
import type { Block, Doc } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import { createGitDocumentStore, type GitDocumentStoreOptions } from "../src/index.ts";
import { createTestRepo, editor, type TestRepo } from "./test-repo.ts";

const repos: TestRepo[] = [];
function newRepo(): TestRepo {
  const repo = createTestRepo();
  repos.push(repo);
  return repo;
}
afterEach(() => {
  for (const repo of repos.splice(0)) repo.remove();
});

const storeFor = (repo: TestRepo, extra: Partial<GitDocumentStoreOptions> = {}) => createGitDocumentStore({ root: repo.root, actor: editor, mergeOutsideEdits: true, ...extra });
const para = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const notes = (a: string, b: string, c: string): Doc => ({ blocks: [para("a", a), para("b", b), para("c", c)] });
const textsOf = (doc: Doc): string[] => doc.blocks.map((block) => (block.content?.[0] as { text: string }).text);

async function failure(promise: Promise<unknown>): Promise<{ readonly kind: BackendErrorKind; readonly message: string }> {
  try {
    await promise;
  } catch (error) {
    if (isBackendError(error)) return { kind: error.kind, message: error.message };
    throw error;
  }
  throw new Error("expected a BackendError, but the call resolved");
}

/** A change made outside the editor: the file's text edited and committed, as a pull or another tool would. */
function editOutside(repo: TestRepo, path: string, from: string, to: string, options: { readonly commit: boolean } = { commit: true }): void {
  const file = join(repo.root, path);
  const before = readFileSync(file, "utf8");
  expect(before).toContain(from);
  writeFileSync(file, before.replace(from, to));
  if (options.commit) {
    repo.git("add", "--", path);
    repo.git("commit", "--quiet", "-m", "Edit outside the editor");
  }
}

describe("a save after the file changed outside the editor", () => {
  test("merges a block changed outside with a different block changed in the editor, as one commit", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const first = await store.save("note", notes("alpha", "beta", "gamma"), null);
    const loaded = await store.load("note");

    editOutside(repo, "note.md", "alpha", "alpha from a commit");
    const outsideHead = repo.git("rev-parse", "HEAD");
    const saved = await store.save("note", notes("alpha", "beta", "gamma from the editor"), loaded!.version);

    expect(saved.merge?.conflicts).toEqual([]);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha from a commit", "beta", "gamma from the editor"]);
    expect(saved.version).not.toBe(first.version);
    const reloaded = await store.load("note");
    expect(reloaded?.version).toBe(saved.version);
    expect(textsOf(reloaded!.doc)).toEqual(["alpha from a commit", "beta", "gamma from the editor"]);
    expect(repo.git("log", "--format=%s", "-n", "1")).toBe("Merge outside changes into note\n");
    expect(repo.git("rev-parse", "HEAD~1")).toBe(outsideHead);
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  test("finds the text the editor loaded in the file's commits when the store was restarted", async () => {
    const repo = newRepo();
    const { version } = await storeFor(repo).save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "beta", "beta from a commit");

    const restarted = storeFor(repo);
    const saved = await restarted.save("note", notes("alpha edited", "beta", "gamma"), version);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha edited", "beta from a commit", "gamma"]);
  });

  test("finds the text the editor loaded when it was never committed", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "alpha", "alpha, saved in Obsidian", { commit: false });
    const loaded = await store.load("note");
    editOutside(repo, "note.md", "gamma", "gamma, saved in Obsidian", { commit: false });

    const saved = await store.save("note", notes("alpha, saved in Obsidian", "beta edited", "gamma"), loaded!.version);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha, saved in Obsidian", "beta edited", "gamma, saved in Obsidian"]);
  });

  test("keeps the front matter, blocks added outside, and a block deleted outside", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    await store.save("note", notes("alpha", "beta", "gamma"), null);
    const original = readFileSync(join(repo.root, "note.md"), "utf8");
    const loaded = await store.load("note");
    writeFileSync(join(repo.root, "note.md"), `---\ntags: [a]\n---\n${original}\nAdded in Obsidian. <!-- b:z -->\n`.replace(/beta[^\n]*\n\n/, ""));

    const saved = await store.save("note", notes("alpha edited", "beta", "gamma"), loaded!.version);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha edited", "gamma", "Added in Obsidian."]);
    expect(readFileSync(join(repo.root, "note.md"), "utf8").startsWith("---\ntags: [a]\n---\n")).toBe(true);
  });

  test("a block changed on both sides is a conflict by default, and nothing is written", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "alpha", "alpha from a commit");
    const before = readFileSync(join(repo.root, "note.md"), "utf8");
    const head = repo.git("rev-parse", "HEAD");

    const result = await failure(store.save("note", notes("alpha from the editor", "beta", "gamma"), version));
    expect(result.kind).toBe("conflict");
    expect(result.message).toContain("1 blocks were changed on both sides");
    expect(readFileSync(join(repo.root, "note.md"), "utf8")).toBe(before);
    expect(repo.git("rev-parse", "HEAD")).toBe(head);
  });

  test("with blockConflicts keep-both, both texts are saved and the conflict is reported", async () => {
    const repo = newRepo();
    const store = storeFor(repo, { blockConflicts: "keep-both" });
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "alpha", "alpha from a commit");

    const saved = await store.save("note", notes("alpha from the editor", "beta", "gamma"), version);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha from a commit", "alpha from the editor", "beta", "gamma"]);
    expect(saved.merge!.conflicts).toEqual([{ blockId: "a", kind: "edited-on-both-sides", ourCopyId: saved.merge!.doc.blocks[1]!.id }]);
    const file = readFileSync(join(repo.root, "note.md"), "utf8");
    expect(file).toContain("alpha from a commit");
    expect(file).toContain("alpha from the editor");
    const reloaded = await store.load("note");
    expect(textsOf(reloaded!.doc)).toEqual(textsOf(saved.merge!.doc));
    expect(new Set(reloaded!.doc.blocks.map((block) => block.id)).size).toBe(4);
  });

  test("a version the store can't find is a conflict", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "alpha", "alpha from a commit");
    expect((await failure(store.save("note", notes("alpha", "beta", "gamma edited"), "a".repeat(64)))).kind).toBe("conflict");
    expect((await failure(store.save("note", notes("alpha", "beta", "gamma edited"), "not a version"))).kind).toBe("conflict");
  });

  test("a document whose loaded file had no block ids is a conflict", async () => {
    const repo = newRepo();
    repo.write("plain.md", "One.\n\nTwo.\n");
    repo.git("add", "--", "plain.md");
    repo.git("commit", "--quiet", "-m", "Add plain");
    const store = storeFor(repo);
    const opened = await store.load("plain");
    editOutside(repo, "plain.md", "One.", "One, edited.");
    expect((await failure(store.save("plain", opened!.doc, opened!.version))).kind).toBe("conflict");
  });

  test("a restore replaces the document and never merges", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const first = await store.save("note", notes("alpha", "beta", "gamma"), null);
    const second = await store.save("note", notes("alpha", "beta", "gamma two"), first.version);
    const history = await store.listHistory("note");
    editOutside(repo, "note.md", "alpha", "alpha from a commit");
    expect((await failure(store.restore("note", history[1]!.commit, second.version))).kind).toBe("conflict");
  });
});

describe("merging is opt-in", () => {
  test("by default a stale save is a conflict, even when the outside edit and the editor's edit are in different blocks", async () => {
    const repo = newRepo();
    const store = storeFor(repo, { mergeOutsideEdits: false });
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "alpha", "alpha from a commit");
    const before = readFileSync(join(repo.root, "note.md"), "utf8");

    expect((await failure(store.save("note", notes("alpha", "beta", "gamma from the editor"), version))).kind).toBe("conflict");
    expect(readFileSync(join(repo.root, "note.md"), "utf8")).toBe(before);
  });

  test("a client that adopts merge.doc keeps the outside edit through its next save", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "alpha", "alpha from a commit");

    const merged = await store.save("note", notes("alpha", "beta", "gamma from the editor"), version);
    const adopted = merged.merge!.doc;
    const next: Doc = { blocks: adopted.blocks.map((block) => (block.id === "c" ? para("c", "gamma, edited again") : block)) };
    await store.save("note", next, merged.version);
    expect(textsOf((await store.load("note"))!.doc)).toEqual(["alpha from a commit", "beta", "gamma, edited again"]);
  });
});

describe("the editor's document is compared in the form a file gives", () => {
  test("an empty attrs and split text runs on a block nobody changed are no change", async () => {
    const repo = newRepo();
    const store = storeFor(repo);
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(repo, "note.md", "alpha", "alpha from a commit");

    const ours: Doc = {
      blocks: [
        { id: "a", type: "paragraph", attrs: {}, content: [{ text: "alp" }, { text: "ha" }] },
        para("b", "beta"),
        para("c", "gamma from the editor"),
      ],
    };
    const saved = await store.save("note", ours, version);
    expect(saved.merge?.conflicts).toEqual([]);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha from a commit", "beta", "gamma from the editor"]);
  });
});
