import { createGitHubStore } from "@molat/backend-git/github";
import { connectBackend, type ConnectOptions, type SavedDocument } from "@molat/sync/backend";
import { expect, it } from "vitest";
import { branchOf, followingVersion } from "../src/index.ts";
import { gitHubWithVault } from "./vault.ts";

const actor = { kind: "user", id: "ann" } as const;
const answer = (status: number, message: string): Response => new Response(JSON.stringify({ message }), { status });

function setup() {
  const github = gitHubWithVault();
  const storeOn = (branch: string) => createGitHubStore({ owner: github.owner, repo: github.repo, branch, folder: "vault", token: github.token, actor, fetch: github.fetch, mergeOutsideEdits: true });
  const moves: string[] = [];
  const open = async (name: string, options?: ConnectOptions) => {
    const seen = followingVersion(storeOn(name));
    const editor = { controller: null, isLocked: false, assets: null, documentId: "", peers: [] };
    const opened = await connectBackend({ identity: { actor }, documents: seen.documents }, "Welcome", editor, options);
    if (opened.kind !== "saved") throw new TypeError(`opened as ${opened.kind}`);
    const page = { editor, openBranch: (to: string) => void moves.push(to) } as unknown as Parameters<typeof branchOf>[0];
    return { opened, editor, branch: branchOf(page, "Welcome", opened, { name, into: "main", person: "Ann Lee", storeOn, shown: seen }) };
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

it("the branch starts from the version the person opened, so what someone else changed on main since is left to the pull request", async () => {
  const { github, open, text, moves, protectMain } = setup();
  const setUpIds = await open("main");
  type(setUpIds.opened, "Our ");
  await setUpIds.opened.close();
  protectMain();
  const { opened, branch } = await open("main");
  const opensAt = github.commits[0]!.sha;
  // The same words, and more than once.
  github.commitFile("vault/Welcome.md", text("main").replace("Our Welcome", "Their Welcome"));
  github.commitFile("vault/Other.md", "# Other\n");
  github.commitFile("vault/Welcome.md", text("main").replace("a small vault", "their small vault"));
  type(opened, "Typed ");
  await opened.save();
  await branch.start!("ann/welcome");
  expect(moves).toEqual(["ann/welcome"]);
  expect(text("ann/welcome")).toContain("Typed Our Welcome");
  expect(text("ann/welcome")).not.toContain("their small vault");
  expect(github.branches.get("ann/welcome")!.commits[1]!.sha).toBe(opensAt);
  expect(text("main")).toContain("Their Welcome");
  await opened.close();
});

it("text that isn't saved goes to the new branch only, also when main takes saves and the automatic save is due", async () => {
  const { github, open, text, moves } = setup();
  const before = text("main");
  const { opened, branch } = await open("main", { saveAfterMs: 1 });
  type(opened, "Private ");
  let duringStart: Promise<void> | undefined;
  github.override = ({ method, url }) => {
    if (method !== "POST" || !url.pathname.endsWith("/git/refs") || duringStart) return undefined;
    // Longer than the automatic save waits.
    duringStart = new Promise((resolve) => setTimeout(resolve, 30));
    return duringStart.then(() => {
      type(opened, "Very ");
      return github.fetch(url, { method, headers: { authorization: `Bearer ${github.token}` }, body: JSON.stringify(github.requests.at(-1)!.body) });
    });
  };
  await branch.start!("ann/welcome");
  expect(duringStart).toBeDefined();
  expect(moves).toEqual(["ann/welcome"]);
  expect(text("ann/welcome")).toContain("# Very Private Welcome");
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(text("main")).toBe(before);
  await opened.close();
  expect(text("main")).toBe(before);
});

it("when the branch can't be started, the text stays and is saved to main again", async () => {
  const { github, open, text, moves } = setup();
  const { opened, editor, branch } = await open("main");
  type(opened, "Typed ");
  github.override = ({ method }) => (method === "POST" ? answer(500, "Server error") : undefined);
  await expect(branch.start!("ann/welcome")).rejects.toMatchObject({ kind: "unavailable" });
  expect([moves, editor.isLocked]).toEqual([[], false]);
  expect(text("main")).not.toContain("Typed");
  github.override = undefined;
  await opened.save();
  expect(opened.status).toBe("saved");
  expect(text("main")).toContain("# Typed Welcome");
  await opened.close();
});

it("an edit that arrives while the text is saved on the branch goes along too", async () => {
  const { github, open, text, moves } = setup();
  const { opened, branch } = await open("main");
  type(opened, "Typed ");
  let isTyped = false;
  github.override = ({ method, body }) => {
    if (method !== "PUT") return undefined;
    if (body?.branch === "main") return answer(409, "Repository rule violations found");
    if (!isTyped) {
      isTyped = true;
      type(opened, "Later ");
    }
    return undefined;
  };
  await branch.start!("ann/welcome");
  expect(moves).toEqual(["ann/welcome"]);
  expect(text("ann/welcome")).toContain("# Later Typed Welcome");
  await opened.close();
});

it("the same name works again after a try that left this page's earlier text there, with or without an answer", async () => {
  for (const isAnswerLost of [false, true]) {
    const { github, open, text, moves } = setup();
    const { opened, branch } = await open("main");
    type(opened, "Typed ");
    let saves = 0;
    github.override = (request) => {
      if (request.method !== "PUT") return undefined;
      saves++;
      if (isAnswerLost && saves === 1) {
        github.override = undefined;
        return github.fetch(request.url, { method: "PUT", headers: { authorization: `Bearer ${github.token}` }, body: JSON.stringify(request.body) }).then(() => answer(502, "Bad gateway"));
      }
      if (saves === 1) type(opened, "Later ");
      return saves === 2 ? answer(503, "Unavailable") : undefined;
    };
    await expect(branch.start!("ann/welcome")).rejects.toMatchObject({ kind: "unavailable" });
    expect(text("ann/welcome")).toContain("# Typed Welcome");
    github.override = undefined;
    type(opened, "More ");
    // Meanwhile it is saved to main, so nothing is unsaved when it goes to the branch.
    if (isAnswerLost) await opened.save();
    await branch.start!("ann/welcome");
    expect(moves).toEqual(["ann/welcome"]);
    expect(text("ann/welcome")).toContain(isAnswerLost ? "# More Typed Welcome" : "# More Later Typed Welcome");
    await opened.close();
  }
});

it("after someone else changed the same words on a main that takes saves, a branch keeps this version", async () => {
  const { github, open, text, moves } = setup();
  const setUpIds = await open("main");
  type(setUpIds.opened, "Our ");
  await setUpIds.opened.close();
  const { opened, branch } = await open("main");
  github.commitFile("vault/Welcome.md", text("main").replace("Our Welcome", "Their Welcome"));
  type(opened, "Typed ");
  await opened.save();
  expect(opened.conflict).not.toBeNull();
  await branch.start!("ann/welcome");
  expect(moves).toEqual(["ann/welcome"]);
  expect(text("ann/welcome")).toContain("Typed Our Welcome");
  expect(text("main")).toContain("Their Welcome");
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

it("a branch that was there and took nothing is opened as it is once nothing is unsaved", async () => {
  const { github, open, text, moves } = setup();
  const { opened, branch } = await open("main");
  const main = github.branches.get("main")!;
  github.branches.set("taken", { files: new Map([...main.files, ["vault/Welcome.md", new TextEncoder().encode("# Other text\n")]]), commits: [...main.commits] });
  type(opened, "Typed ");
  await expect(branch.start!("taken")).rejects.toMatchObject({ kind: "conflict" });
  await opened.save();
  await branch.start!("taken");
  expect(moves).toEqual(["taken"]);
  expect([text("taken"), text("main").includes("Typed")]).toEqual(["# Other text\n", true]);
  await opened.close();
});
