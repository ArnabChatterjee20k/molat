// Pending suggestions in a document file (#541): a save writes them, and a load gives them back.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findBlockSuggestions, withSuggestionsResolved } from "@molat/engine";
import type { Block, Doc } from "@molat/engine";
import { afterEach, expect, test } from "vitest";
import { plainDoc, suggestedEdits } from "../../../test-support/suggested-edits.ts";
import { createGitDocumentStore, createGitHubStore, type GitDocumentStoreOptions } from "../src/index.ts";
import { createFakeGitHub } from "./github-fake.ts";
import { createTestRepo, editor, type TestRepo } from "./test-repo.ts";

const repos: TestRepo[] = [];
function newStore(extra: Partial<GitDocumentStoreOptions> = {}) {
  const repo = createTestRepo();
  repos.push(repo);
  return { repo, store: createGitDocumentStore({ root: repo.root, actor: editor, ...extra }) };
}
afterEach(() => {
  for (const repo of repos.splice(0)) repo.remove();
});

/** The document as a file gives it: a heading of level 1, the default, has no attrs. */
const asRead = (doc: Doc): Doc => ({ blocks: doc.blocks.map(({ attrs, ...block }) => ({ ...block, ...(attrs && !(block.type === "heading" && attrs.level === 1) ? { attrs } : {}) })) });

test("every kind of suggestion is there again after a load, so it can still be accepted or rejected", async () => {
  const { store } = newStore();
  let count = 0;
  for (const [name, suggested, direct] of suggestedEdits) {
    const id = `note-${count++}`;
    await store.save(id, suggested, null);
    const loaded = (await store.load(id))!.doc;
    expect(loaded, name).toEqual(asRead(suggested));
    expect(withSuggestionsResolved(loaded, "original"), name).toEqual(asRead(plainDoc));
    expect(withSuggestionsResolved(loaded, "accepted").blocks.length, name).toBe(direct.blocks.length);
  }
});

test("the GitHub store gives them back too", async () => {
  const fake = createFakeGitHub();
  const store = createGitHubStore({ owner: fake.owner, repo: fake.repo, branch: fake.branch, token: fake.token, actor: editor, fetch: fake.fetch });
  const [, suggested] = suggestedEdits.find(([name]) => name === "a move")!;
  await store.save("note", suggested, null);
  expect((await store.load("note"))!.doc).toEqual(asRead(suggested));
});

test("a save that merges an edit made outside the editor keeps the suggestions of both", async () => {
  const { repo, store } = newStore({ mergeOutsideEdits: true });
  const para = (id: string, text: string, more: Partial<Block> = {}): Block => ({ id, type: "paragraph", content: [{ text }], ...more });
  const author = { kind: "user", id: "ann" } as const;
  const removal = { kind: "remove", suggestion: "s1", author } as const;
  const { version } = await store.save("note", { blocks: [para("a", "alpha"), para("b", "beta", { suggestion: removal })] }, null);
  const file = join(repo.root, "note.md");
  writeFileSync(file, readFileSync(file, "utf8").replace("alpha", "alpha outside"));
  repo.git("commit", "--quiet", "-am", "Edit outside the editor");
  const insert = { kind: "insert", suggestion: "s2", author } as const;
  const saved = await store.save("note", { blocks: [para("a", "alpha"), para("b", "beta", { suggestion: removal }), para("c", "new", { suggestion: insert })] }, version);
  const merged = { blocks: [para("a", "alpha outside"), para("b", "beta", { suggestion: removal }), para("c", "new", { suggestion: insert })] };
  expect(saved.merge).toEqual({ doc: merged, conflicts: [] });
  expect((await store.load("note"))!.doc).toEqual(merged);
});

test("with keepReviewMarks off, a file's suggestions are dropped and its text stays", async () => {
  const { store } = newStore({ keepReviewMarks: false });
  const [, suggested] = suggestedEdits.find(([name]) => name === "a new block")!;
  await store.save("note", suggested, null);
  const { doc } = (await store.load("note"))!;
  expect(findBlockSuggestions(doc)).toEqual([]);
  expect(doc.blocks.map((block) => block.id)).toEqual(suggested.blocks.map((block) => block.id));
});
