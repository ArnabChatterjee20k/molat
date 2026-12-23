import { createGitHubStore } from "@molat/backend-git/github";
import type { Doc } from "@molat/engine";
import { openSaved } from "@molat/sync/backend";
import { expect, it } from "vitest";
import { historyOf } from "../src/index.ts";
import { gitHubWithVault } from "./vault.ts";

function setup() {
  const github = gitHubWithVault();
  const actor = { kind: "user", id: "ann" } as const;
  const documents = createGitHubStore({ owner: github.owner, repo: github.repo, branch: github.branch, folder: "vault", token: github.token, actor, fetch: github.fetch });
  const fileText = (path: string): string => new TextDecoder().decode(github.files.get(path));
  return { github, documents, backend: { identity: { actor }, documents }, fileText };
}

/** The text without its id comments, which stand on a line of their own or end one. */
const withoutIds = (markdown: string): string => markdown.replace(/^<!-- (?:b|cols):[^>]*-->\n+/gm, "").replace(/ ?<!-- b:[^>]*-->/g, "");
const firstText = (doc: Doc): string => (doc.blocks[0]!.content![0] as { text: string }).text;

function type(editor: Awaited<ReturnType<typeof openSaved>>["editor"], text: string): void {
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

it("a restore first saves what was typed, so both are commits", async () => {
  const { github, documents, backend } = setup();
  const opened = await openSaved(backend, "Welcome");
  const [original] = await documents.listHistory("Welcome");
  type(opened.editor, "Typed ");
  await historyOf(documents, opened).restore("Welcome", original!.commit, null);

  expect(github.commits.slice(0, 2).map(({ message }) => message.split("\n", 1)[0])).toEqual([`Restore Welcome to ${original!.commit.slice(0, 8)}`, "Add block ids to Welcome"]);
  expect(firstText((await documents.load("Welcome"))!.doc)).toBe("Welcome");
  const [, typed] = await documents.listHistory("Welcome");
  expect(firstText((await documents.loadAt("Welcome", typed!.commit))!.doc)).toBe("Typed Welcome");
});

it("a restore is refused while the typed text can't be saved to this document", async () => {
  const { github, documents, backend, fileText } = setup();
  const [original] = await documents.listHistory("Welcome");

  const behind = await openSaved(backend, "Welcome");
  github.commitFile("vault/Welcome.md", "# Changed elsewhere\n");
  type(behind.editor, "Typed ");
  await expect(historyOf(documents, behind).restore("Welcome", original!.commit, null)).rejects.toMatchObject({ kind: "conflict" });
  expect(fileText("vault/Welcome.md")).toBe("# Changed elsewhere\n");

  const reader = await openSaved(backend, "projects/launch");
  type(reader.editor, "Typed ");
  github.override = (request) => (request.method === "PUT" ? new Response("{}", { status: 403 }) : undefined);
  await expect(historyOf(documents, reader).restore("projects/launch", original!.commit, null)).rejects.toMatchObject({ kind: "forbidden" });
});
