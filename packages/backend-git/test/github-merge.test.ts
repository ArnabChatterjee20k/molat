// GitHub mode's `mergeOutsideEdits`: a save on a stale blob id merges the outside commit block by block, as the local store does.
import { isBackendError, type BackendErrorKind } from "@molat/backend";
import type { Block, Doc } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { createGitHubStore, type GitHubStoreOptions } from "../src/index.ts";
import { blobId, createFakeGitHub, jsonResponse, type FakeGitHub, type FakeRequest } from "./github-fake.ts";
import { editor } from "./test-repo.ts";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

function storeOver(fake: FakeGitHub, extra: Partial<GitHubStoreOptions> = {}) {
  return createGitHubStore({
    owner: fake.owner,
    repo: fake.repo,
    branch: fake.branch,
    folder: "vault",
    token: fake.token,
    actor: editor,
    fetch: fake.fetch,
    mergeOutsideEdits: true,
    ...extra,
  });
}

const para = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const notes = (a: string, b: string, c: string): Doc => ({ blocks: [para("a", a), para("b", b), para("c", c)] });
const textsOf = (doc: Doc): string[] => doc.blocks.map((block) => (block.content?.[0] as { text: string }).text);
const fileText = (fake: FakeGitHub, path = "vault/note.md"): string => decoder.decode(fake.files.get(path));
const isBlobRead = (request: FakeRequest): boolean => request.method === "GET" && request.url.pathname.includes("/git/blobs/");

/** A commit by someone else that replaces `from` with `to` in the file, as a pull request or the web editor would. */
function editOutside(fake: FakeGitHub, from: string, to: string, path = "vault/note.md"): void {
  const before = fileText(fake, path);
  expect(before).toContain(from);
  fake.commitFile(path, before.replace(from, to));
}

async function failure(promise: Promise<unknown>): Promise<{ readonly kind: BackendErrorKind; readonly message: string }> {
  try {
    await promise;
  } catch (error) {
    if (isBackendError(error)) return { kind: error.kind, message: error.message };
    throw error;
  }
  throw new Error("expected a BackendError, but the call resolved");
}

describe("a save after the file changed outside the editor", () => {
  test("merges a block changed by an outside commit with a different block changed in the editor, as one commit", async () => {
    const fake = createFakeGitHub();
    const store = storeOver(fake);
    await store.save("note", notes("alpha", "beta", "gamma"), null);
    const loaded = await store.load("note");
    editOutside(fake, "alpha", "alpha from a commit");
    const commits = fake.commits.length;

    const saved = await store.save("note", notes("alpha", "beta", "gamma from the editor"), loaded!.version);

    expect(saved.merge?.conflicts).toEqual([]);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha from a commit", "beta", "gamma from the editor"]);
    expect(fake.commits.length).toBe(commits + 1);
    expect(fake.commits[0]?.message.split("\n", 1)[0]).toBe("Merge outside changes into note");
    expect(saved.version).toBe(blobId(fake.files.get("vault/note.md")!));
    const reloaded = await store.load("note");
    expect(reloaded?.version).toBe(saved.version);
    expect(textsOf(reloaded!.doc)).toEqual(["alpha from a commit", "beta", "gamma from the editor"]);
    // The text the editor loaded was in the store's memory: no blob request.
    expect(fake.requests.some(isBlobRead)).toBe(false);
  });

  test("a new store reads the text the editor loaded from the blobs API, by the version's blob id", async () => {
    const fake = createFakeGitHub();
    const { version } = await storeOver(fake).save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(fake, "beta", "beta from a commit");

    const restarted = storeOver(fake);
    const saved = await restarted.save("note", notes("alpha edited", "beta", "gamma"), version);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha edited", "beta from a commit", "gamma"]);
    const blobReads = fake.requests.filter(isBlobRead);
    expect(blobReads.map((request) => request.url.pathname)).toEqual([`/repos/acme/vault/git/blobs/${version}`]);
    expect(blobReads[0]?.headers.authorization).toBe(`Bearer ${fake.token}`);
  });

  test("keeps the front matter, blocks added outside, and a block deleted outside", async () => {
    const fake = createFakeGitHub();
    const store = storeOver(fake);
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    const original = fileText(fake);
    fake.commitFile("vault/note.md", `---\ntags: [a]\n---\n${original}\nAdded on GitHub. <!-- b:z -->\n`.replace(/beta[^\n]*\n\n/, ""));

    const saved = await store.save("note", notes("alpha edited", "beta", "gamma"), version);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha edited", "gamma", "Added on GitHub."]);
    expect(fileText(fake).startsWith("---\ntags: [a]\n---\n")).toBe(true);
  });

  test("a block changed on both sides is a conflict by default, and nothing is written", async () => {
    const fake = createFakeGitHub();
    const store = storeOver(fake);
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(fake, "alpha", "alpha from a commit");
    const before = fileText(fake);
    const commits = fake.commits.length;

    const result = await failure(store.save("note", notes("alpha from the editor", "beta", "gamma"), version));
    expect(result.kind).toBe("conflict");
    expect(result.message).toContain("1 blocks were changed on both sides");
    expect(fileText(fake)).toBe(before);
    expect(fake.commits.length).toBe(commits);
    expect(fake.requests.some((request) => request.method === "PUT" && String(request.body?.message ?? "").startsWith("Merge"))).toBe(false);
  });

  test("with blockConflicts keep-both, both texts are saved and the conflict is reported", async () => {
    const fake = createFakeGitHub();
    const store = storeOver(fake, { blockConflicts: "keep-both" });
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(fake, "alpha", "alpha from a commit");

    const saved = await store.save("note", notes("alpha from the editor", "beta", "gamma"), version);
    expect(textsOf(saved.merge!.doc)).toEqual(["alpha from a commit", "alpha from the editor", "beta", "gamma"]);
    expect(saved.merge!.conflicts).toEqual([{ blockId: "a", kind: "edited-on-both-sides", ourCopyId: saved.merge!.doc.blocks[1]!.id }]);
    const reloaded = await store.load("note");
    expect(textsOf(reloaded!.doc)).toEqual(textsOf(saved.merge!.doc));
    expect(new Set(reloaded!.doc.blocks.map((block) => block.id)).size).toBe(4);
  });

  test("a version that names no blob, or isn't a blob id, is a conflict", async () => {
    const fake = createFakeGitHub();
    const store = storeOver(fake);
    await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(fake, "alpha", "alpha from a commit");
    const edited = notes("alpha", "beta", "gamma edited");

    expect((await failure(store.save("note", edited, "a".repeat(40)))).kind).toBe("conflict");
    const requests = fake.requests.length;
    expect((await failure(store.save("note", edited, "not a version"))).kind).toBe("conflict");
    expect(fake.requests.slice(requests).some(isBlobRead)).toBe(false);

    fake.override = (request) => (isBlobRead(request) ? jsonResponse(422, { message: "Object is not a blob" }) : undefined);
    expect((await failure(store.save("note", edited, "b".repeat(40)))).kind).toBe("conflict");
  });

  test("a base blob over the file size cap is no base, and one whose content doesn't match its id is refused", async () => {
    const fake = createFakeGitHub();
    const { version } = await storeOver(fake).save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(fake, "alpha", "alpha from a commit");
    const edited = notes("alpha", "beta", "gamma edited");

    fake.override = (request) => (isBlobRead(request) ? jsonResponse(200, { sha: version, size: 10 * 1024 * 1024, encoding: "base64", content: "" }) : undefined);
    expect((await failure(storeOver(fake).save("note", edited, version))).kind).toBe("conflict");

    const other = encoder.encode("Other text. <!-- b:a -->\n");
    fake.override = (request) =>
      isBlobRead(request) ? jsonResponse(200, { sha: version, size: other.length, encoding: "base64", content: Buffer.from(other).toString("base64") }) : undefined;
    expect((await failure(storeOver(fake).save("note", edited, version))).kind).toBe("unavailable");
    fake.override = undefined;
  });

  test("a document whose loaded file had no block ids is a conflict", async () => {
    const fake = createFakeGitHub();
    fake.commitFile("vault/plain.md", "One.\n\nTwo.\n");
    const store = storeOver(fake);
    const opened = await store.load("plain");
    editOutside(fake, "One.", "One, edited.", "vault/plain.md");
    expect((await failure(store.save("plain", opened!.doc, opened!.version))).kind).toBe("conflict");
  });

  test("a restore replaces the document and never merges", async () => {
    const fake = createFakeGitHub();
    const store = storeOver(fake);
    const first = await store.save("note", notes("alpha", "beta", "gamma"), null);
    const second = await store.save("note", notes("alpha", "beta", "gamma two"), first.version);
    const history = await store.listHistory("note");
    editOutside(fake, "alpha", "alpha from a commit");
    expect((await failure(store.restore("note", history[1]!.commit, second.version))).kind).toBe("conflict");
  });
});

describe("merging is opt-in", () => {
  test("by default a stale save is a conflict, even when the two edits are in different blocks", async () => {
    const fake = createFakeGitHub();
    const store = storeOver(fake, { mergeOutsideEdits: false });
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(fake, "alpha", "alpha from a commit");
    const before = fileText(fake);

    expect((await failure(store.save("note", notes("alpha", "beta", "gamma from the editor"), version))).kind).toBe("conflict");
    expect(fileText(fake)).toBe(before);
    expect(fake.requests.some(isBlobRead)).toBe(false);
  });

  test("a client that adopts merge.doc keeps the outside edit through its next save", async () => {
    const fake = createFakeGitHub();
    const store = storeOver(fake);
    const { version } = await store.save("note", notes("alpha", "beta", "gamma"), null);
    editOutside(fake, "alpha", "alpha from a commit");

    const merged = await store.save("note", notes("alpha", "beta", "gamma from the editor"), version);
    const next: Doc = { blocks: merged.merge!.doc.blocks.map((block) => (block.id === "c" ? para("c", "gamma, edited again") : block)) };
    await store.save("note", next, merged.version);
    expect(textsOf((await store.load("note"))!.doc)).toEqual(["alpha from a commit", "beta", "gamma, edited again"]);
  });
});
