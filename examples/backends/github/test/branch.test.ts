import { createGitHubStore } from "@molat/backend-git/github";
import { connectBackend, type SavedDocument } from "@molat/sync/backend";
import { expect, it } from "vitest";
import { branchOf, followingVersion } from "../src/index.ts";
import { gitHubWithVault } from "./vault.ts";

const actor = { kind: "user", id: "ann" } as const;
const answer = (status: number, message: string): Response => new Response(JSON.stringify({ message }), { status });

function setup() {
  const github = gitHubWithVault();
  const storeOn = (branch: string) => createGitHubStore({ owner: github.owner, repo: github.repo, branch, folder: "vault", token: github.token, actor, fetch: github.fetch, mergeOutsideEdits: true });
  const moves: string[] = [];
  const open = async (name: string) => {
    const seen = followingVersion(storeOn(name));
    const editor = { controller: null, isLocked: false, assets: null, documentId: "", peers: [] };
    const opened = await connectBackend({ identity: { actor }, documents: seen.documents }, "Welcome", editor);
    if (opened.kind !== "saved") throw new TypeError(`opened as ${opened.kind}`);
    const page = { editor, openBranch: (to: string) => void moves.push(to) } as unknown as Parameters<typeof branchOf>[0];
    return { opened, editor, branch: branchOf(page, "Welcome", opened, { name, into: "main", person: "Ann Lee", storeOn, versionShown: seen.version }) };
  };
  const text = (branch: string): string => new TextDecoder().decode(github.branches.get(branch)!.files.get("vault/Welcome.md"));
  const protectMain = (): void => {
    github.override = (request) => (request.method === "PUT" && request.body?.branch === "main" ? answer(409, "Repository rule violations found\n\nChanges must be made through a pull request.") : undefined);
  };
  return { github, open, text, moves, protectMain };
}

function type(opened: SavedDocument, text: string): void {
  const { editor } = opened;
  expect(editor.apply({ actor, ops: [{ type: "insert_inline", blockId: editor.doc.blocks[0]!.id, offset: 0, inlines: [{ text }] }] }).ok).toBe(true);
}

it("text a protected main refused goes along to the new branch, and from there into a pull request", async () => {
  const { github, open, text, moves, protectMain } = setup();
  protectMain();
  const before = text("main");
  const { opened, branch } = await open("main");
  expect(branch.suggestedName).toBe("Ann-Lee/Welcome");
  type(opened, "Typed ");
  await opened.save();
  expect([opened.isReadOnly, opened.status]).toEqual([true, "waiting"]);
  await branch.start!("ann/welcome");
  expect(moves).toEqual(["ann/welcome"]);
  expect(text("ann/welcome")).toContain("# Typed Welcome");
  expect(text("main")).toBe(before);
  // Given up on main only now, so nothing asks before the page is left, and nothing of it is saved twice.
  expect(opened.status).toBe("saved");
  await opened.close();

  const own = await open("ann/welcome");
  type(own.opened, "More ");
  const proposed = await own.branch.propose!("Better welcome");
  expect(proposed).toMatchObject({ number: 1, isNew: true });
  expect(text("ann/welcome")).toContain("# More Typed Welcome");
  expect(github.pullRequests).toMatchObject([{ title: "Better welcome", head: "ann/welcome", base: "main" }]);
  expect(await own.branch.propose!("Again")).toMatchObject({ number: 1, isNew: false });
  await own.opened.close();
});

it("an edit pushed to main meanwhile is merged with the text that goes along", async () => {
  const { github, open, text, protectMain } = setup();
  const setUpIds = await open("main");
  type(setUpIds.opened, "Our ");
  await setUpIds.opened.close();
  protectMain();
  const { opened, branch } = await open("main");
  github.commitFile("vault/Welcome.md", text("main").replace("a small vault", "their small vault"));
  type(opened, "Typed ");
  await branch.start!("ann/welcome");
  expect(text("ann/welcome")).toContain("Typed Our Welcome");
  expect(text("ann/welcome")).toContain("their small vault");
  await opened.close();
});

it("when the text can't go along, the page stays as it is and still has it", async () => {
  const { github, open, moves, protectMain } = setup();
  protectMain();
  const { opened, editor, branch } = await open("main");
  type(opened, "Typed ");
  // The branch is there already, with other text.
  const main = github.branches.get("main")!;
  github.branches.set("taken", { files: new Map([...main.files, ["vault/Welcome.md", new TextEncoder().encode("# Other text\n")]]), commits: [...main.commits] });
  await expect(branch.start!("taken")).rejects.toMatchObject({ kind: "conflict" });
  await expect(branch.start!("not a name")).rejects.toMatchObject({ kind: "invalid" });
  expect([moves, opened.status, editor.isLocked]).toEqual([[], "waiting", opened.isReadOnly]);
  expect(JSON.stringify(opened.editor.doc)).toContain("Typed Welcome");
  await opened.close().catch(() => {});
});

it("nothing is proposed when there is nothing to, or when the last edits aren't saved", async () => {
  const { github, open } = setup();
  await (await open("main")).branch.start!("ann/welcome");
  const { opened, branch } = await open("ann/welcome");
  await expect(branch.propose!("Nothing")).rejects.toMatchObject({ kind: "invalid" });
  github.override = (request) => (request.method === "PUT" ? answer(403, "Resource not accessible") : undefined);
  type(opened, "Typed ");
  await expect(branch.propose!("Not saved")).rejects.toMatchObject({ kind: "forbidden" });
  expect(github.pullRequests).toEqual([]);
  await opened.close().catch(() => {});
});

it("a reader only sees the branch's name", async () => {
  const { github, open } = setup();
  github.access = { permissions: { pull: true, push: false } };
  expect((await open("main")).branch).toEqual({ name: "main", into: "main" });
});
