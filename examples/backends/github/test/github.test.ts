import type { Backend } from "@molat/backend";
import { createGitHubStore } from "@molat/backend-git/github";
import type { Doc } from "@molat/engine";
import { connectBackend, type SavedDocument } from "@molat/sync/backend";
import { expect, it } from "vitest";
import { followingVersion, historyOf } from "../src/index.ts";
import { gitHubWithVault } from "./vault.ts";

function setup() {
  const github = gitHubWithVault();
  const actor = { kind: "user", id: "ann" } as const;
  const documents = createGitHubStore({ owner: github.owner, repo: github.repo, branch: github.branch, folder: "vault", token: github.token, actor, fetch: github.fetch, mergeOutsideEdits: true });
  const fileText = (path: string): string => new TextDecoder().decode(github.files.get(path));
  const seen = followingVersion(documents);
  /** Restores as the page does. */
  const restore = (opened: SavedDocument, documentId: string, commit: string) => historyOf(documents, opened, seen.version).restore!(documentId, commit, null);
  return { github, documents, backend: { identity: { actor }, documents: seen.documents }, fileText, restore };
}

/** The text without its id comments, which stand on a line of their own or end one. */
const withoutIds = (markdown: string): string => markdown.replace(/^<!-- (?:b|cols):[^>]*-->\n+/gm, "").replace(/ ?<!-- b:[^>]*-->/g, "");
const firstText = (doc: Doc): string => (doc.blocks[0]!.content![0] as { text: string }).text;

/** Opens a document as the page does, with only the parts of <molat-editor> that takes. */
async function openSaved(backend: Backend, documentId: string): Promise<SavedDocument> {
  const opened = await connectBackend(backend, documentId, { controller: null, isLocked: false, assets: null, documentId: "", peers: [] });
  if (opened.kind !== "saved") throw new TypeError(`opened as ${opened.kind}`);
  return opened;
}

function type(editor: SavedDocument["editor"], text: string): void {
  const result = editor.apply({ actor: { kind: "user", id: "ann" }, ops: [{ type: "insert_inline", blockId: editor.doc.blocks[0]!.id, offset: 0, inlines: [{ text }] }] });
  if (!result.ok) throw new Error(result.error.message);
}

it("the example vault opens, and its first save changes only what was edited", async () => {
  const { documents, backend, fileText } = setup();
  expect((await documents.listDocuments()).documentIds).toEqual(expect.arrayContaining(["Welcome", "projects/launch"]));
  for (const documentId of ["Welcome", "projects/launch"]) {
    const path = `vault/${documentId}.md`;
    const before = fileText(path);
    const opened = await openSaved(backend, documentId);
    type(opened.editor, "My ");
    await opened.close();
    expect(fileText(path)).toContain("<!-- b:");
    expect(withoutIds(fileText(path))).toBe(before.replace("# ", "# My "));
  }
});

it("two people who change different parts of a document both see both changes after their next save", async () => {
  const { documents, backend, fileText } = setup();
  const setUpIds = await openSaved(backend, "Welcome");
  type(setUpIds.editor, "Our ");
  await setUpIds.close();

  const editIn = (opened: SavedDocument, index: number, text: string): void => {
    const blockId = opened.editor.doc.blocks[index]!.id;
    expect(opened.editor.apply({ actor: { kind: "user", id: "ann" }, ops: [{ type: "insert_inline", blockId, offset: 0, inlines: [{ text }] }] }).ok).toBe(true);
  };
  const ann = await openSaved(backend, "Welcome");
  const bo = await openSaved({ identity: { actor: { kind: "user", id: "bo" } }, documents }, "Welcome");
  editIn(bo, 1, "Bo was here. ");
  await bo.save();
  for (const text of ["First ", "Second "]) {
    editIn(ann, 0, text);
    await ann.save();
    expect([ann.status, ann.conflict]).toEqual(["saved", null]);
    expect(fileText("vault/Welcome.md")).toContain("Bo was here. ");
  }
  editIn(bo, 1, "Again: ");
  await bo.save();
  const stored = (await documents.load("Welcome"))!.doc;
  expect(firstText(stored)).toBe("Second First Our Welcome");
  expect(bo.editor.doc).toEqual(stored);
  editIn(ann, 0, "Third ");
  await ann.save();
  expect(ann.editor.doc).toEqual((await documents.load("Welcome"))!.doc);
  expect(fileText("vault/Welcome.md")).toContain("Again: Bo was here. ");
});

it("a restore first saves what was typed, so both are commits", async () => {
  const { github, documents, backend, restore } = setup();
  const opened = await openSaved(backend, "Welcome");
  const [original] = await documents.listHistory("Welcome");
  type(opened.editor, "Typed ");
  await restore(opened, "Welcome", original!.commit);

  expect(github.commits.slice(0, 2).map(({ message }) => message.split("\n", 1)[0])).toEqual([`Restore Welcome to ${original!.commit.slice(0, 8)}`, "Add block ids to Welcome"]);
  expect(firstText((await documents.load("Welcome"))!.doc)).toBe("Welcome");
  const [, typed] = await documents.listHistory("Welcome");
  expect(firstText((await documents.loadAt("Welcome", typed!.commit))!.doc)).toBe("Typed Welcome");
});

it("a restore is refused while the typed text can't be saved to this document", async () => {
  const { github, documents, backend, fileText, restore } = setup();
  const [original] = await documents.listHistory("Welcome");

  const behind = await openSaved(backend, "Welcome");
  github.commitFile("vault/Welcome.md", "# Changed elsewhere\n");
  type(behind.editor, "Typed ");
  await expect(restore(behind, "Welcome", original!.commit)).rejects.toMatchObject({ kind: "conflict" });
  expect(fileText("vault/Welcome.md")).toBe("# Changed elsewhere\n");

  const reader = await openSaved(backend, "projects/launch");
  type(reader.editor, "Typed ");
  github.override = (request) => (request.method === "PUT" ? new Response("{}", { status: 403 }) : undefined);
  await expect(restore(reader, "projects/launch", original!.commit)).rejects.toMatchObject({ kind: "forbidden" });
});

it("a restore is refused when someone pushed a version this page hasn't shown", async () => {
  const { github, documents, backend, fileText, restore } = setup();
  const [original] = await documents.listHistory("Welcome");
  const opened = await openSaved(backend, "Welcome");
  github.commitFile("vault/Welcome.md", "# Changed elsewhere\n");
  await expect(restore(opened, "Welcome", original!.commit)).rejects.toMatchObject({ kind: "conflict" });
  expect(fileText("vault/Welcome.md")).toBe("# Changed elsewhere\n");
});

it("a restore works after a save whose answer got lost", async () => {
  const { github, documents, backend, restore } = setup();
  const [original] = await documents.listHistory("Welcome");
  // The vault's file has no ids yet: with them, what is loaded after the save is what was sent.
  const first = await openSaved(backend, "Welcome");
  type(first.editor, "Typed ");
  await first.close();

  const opened = await openSaved(backend, "Welcome");
  type(opened.editor, "Again ");
  github.override = (request) => {
    if (request.method !== "PUT") return undefined;
    github.override = undefined;
    // GitHub makes the commit, and the connection drops.
    return github.fetch(request.url, { method: "PUT", headers: request.headers, body: JSON.stringify(request.body) }).then(() => Promise.reject(new TypeError("connection lost")));
  };
  await opened.save();
  expect(opened.status).toBe("waiting");
  await opened.save();
  expect(opened.status).toBe("saved");
  await restore(opened, "Welcome", original!.commit);
  expect(firstText((await documents.load("Welcome"))!.doc)).toBe("Welcome");
});

it("someone who can only read gets the history without a restore", async () => {
  const { github, documents, backend } = setup();
  github.access = { permissions: { pull: true, push: false } };
  const history = historyOf(documents, await openSaved(backend, "Welcome"), () => null);
  const [original] = await history.listHistory("Welcome");
  expect(firstText((await history.loadAt!("Welcome", original!.commit))!.doc)).toBe("Welcome");
  expect(history.restore).toBeUndefined();
});
