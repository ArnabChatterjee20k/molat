import { isBackendError, type BackendError, type BackendErrorKind } from "@molat/backend";
import type { Actor, Block, Doc } from "@molat/engine";
import { describe, expect, test, vi } from "vitest";
import { timeBudgetMs, timeFastestAsync, timeFastestComputing } from "../../../test-support/time-budget.ts";
import { createGitHubStore, type GitHubLimits, type GitHubStoreOptions } from "../src/index.ts";
import { blobId, createFakeGitHub, jsonResponse, type FakeGitHub, type FakeRequest } from "./github-fake.ts";
import { editor, paragraphDoc } from "./test-repo.ts";

const encoder = new TextEncoder();

function setup(options: { readonly limits?: Partial<GitHubLimits>; readonly actor?: Actor; readonly store?: Partial<GitHubStoreOptions>; readonly fake?: FakeGitHub } = {}) {
  const fake = options.fake ?? createFakeGitHub();
  const store = createGitHubStore({
    owner: fake.owner,
    repo: fake.repo,
    branch: fake.branch,
    folder: "vault",
    token: fake.token,
    actor: options.actor ?? editor,
    fetch: fake.fetch,
    ...(options.limits ? { limits: options.limits } : {}),
    ...options.store,
  });
  return { fake, store };
}

async function rejection(promise: Promise<unknown>): Promise<BackendError> {
  try {
    await promise;
  } catch (error) {
    if (isBackendError(error)) return error;
    throw error;
  }
  throw new Error("expected a BackendError, but the call resolved");
}

const withoutIdComments = (markdown: string): string => markdown.replace(/ ?<!-- b:[^>]*-->/g, "").trim();
const textOfFile = (fake: FakeGitHub, path: string): string => new TextDecoder().decode(fake.files.get(path));
const vaultNote = "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n";

function replaceText(doc: Doc, index: number, text: string): Doc {
  const blocks: Block[] = doc.blocks.map((block, at) => (at === index ? { ...block, content: [{ text }] } : block));
  return { blocks };
}

/** A contents answer for `text`, with fields replaced by `patch`. */
function fileAnswer(text: string, patch: Record<string, unknown> = {}): Response {
  const bytes = encoder.encode(text);
  return jsonResponse(200, { type: "file", sha: blobId(bytes), size: bytes.length, encoding: "base64", content: Buffer.from(bytes).toString("base64"), ...patch });
}

const isContentsRead = (request: FakeRequest): boolean => request.method === "GET" && request.url.pathname.includes("/contents/");

describe("a vault file without block ids", () => {
  test("opens, gets ids in one commit on its first save, and later saves touch only the edited block", async () => {
    const { fake, store } = setup();
    fake.commitFile("vault/note.md", vaultNote);

    const opened = await store.load("note");
    expect(opened?.doc.blocks.map((block) => block.type)).toEqual(["heading", "paragraph", "paragraph"]);
    expect(opened?.doc.blocks[0]?.attrs?.level ?? 1).toBe(1);
    const commitsBefore = fake.commits.length;

    const first = await store.save("note", opened!.doc, opened!.version);
    expect(fake.commits.length).toBe(commitsBefore + 1);
    expect(fake.commits[0]?.message.split("\n", 1)[0]).toBe("Add block ids to note");
    expect(textOfFile(fake, "vault/note.md")).toContain("<!-- b:");
    expect(withoutIdComments(textOfFile(fake, "vault/note.md"))).toBe(withoutIdComments(vaultNote));

    const reopened = await store.load("note");
    expect(reopened?.version).toBe(first.version);
    const before = textOfFile(fake, "vault/note.md").split("\n");
    await store.save("note", replaceText(reopened!.doc, 2, "Second paragraph, edited."), first.version);
    const after = textOfFile(fake, "vault/note.md").split("\n");
    expect(fake.commits[0]?.message.split("\n", 1)[0]).toBe("Update note");
    expect(after.filter((line, at) => line !== before[at])).toHaveLength(1);
    expect(textOfFile(fake, "vault/note.md")).toContain("Second paragraph, edited. <!-- b:");
  });

  test("front matter is kept, and the folder option scopes every path", async () => {
    const { fake, store } = setup();
    fake.commitFile("vault/with-front.md", "---\ntitle: Kept\n---\n\nBody.\n");
    const loaded = await store.load("with-front");
    await store.save("with-front", replaceText(loaded!.doc, 0, "Edited."), loaded!.version);
    expect(textOfFile(fake, "vault/with-front.md").startsWith("---\ntitle: Kept\n---\n")).toBe(true);
    expect(await store.load("README")).toBeNull();
  });
});

describe("saves", () => {
  test("a save is one commit by the actor, with trailers; an agent adds its model and run", async () => {
    const agent: Actor = { kind: "agent", id: "scribe", model: "some-model", runId: "run-7" };
    const { fake, store } = setup({ actor: agent });
    await store.save("notes/idea", paragraphDoc("x"), null);
    const put = fake.requests.find((request) => request.method === "PUT");
    expect(put?.url.pathname).toBe("/repos/acme/vault/contents/vault/notes/idea.md");
    expect(put?.body?.branch).toBe("main");
    expect(put?.body?.author).toEqual({ name: "scribe", email: "scribe@agents.molat.invalid" });
    expect(put?.body?.committer).toBeUndefined();
    expect(String(put?.body?.message)).toBe("Create notes/idea\n\nMolat-Actor: agent:scribe\nModel: some-model\nRun-Id: run-7");
    expect(fake.commits[0]?.authorName).toBe("scribe");
  });

  test("a save with no change makes no commit and no write request", async () => {
    const { fake, store } = setup();
    const { version } = await store.save("same", paragraphDoc("x"), null);
    const loaded = await store.load("same");
    const commits = fake.commits.length;
    const requests = fake.requests.length;
    expect(await store.save("same", loaded!.doc, version)).toEqual({ version });
    expect(fake.commits.length).toBe(commits);
    expect(fake.requests.slice(requests).every((request) => request.method === "GET")).toBe(true);
  });

  test("a file changed outside the editor is a conflict, and the outside edit stays", async () => {
    const { fake, store } = setup();
    const { version } = await store.save("shared", paragraphDoc("mine"), null);
    fake.commitFile("vault/shared.md", "changed elsewhere\n");
    expect((await rejection(store.save("shared", paragraphDoc("later"), version))).kind).toBe("conflict");
    expect(textOfFile(fake, "vault/shared.md")).toBe("changed elsewhere\n");
  });

  test("a change that lands between the read and the write is a conflict: GitHub's check on the file id refuses the write (409)", async () => {
    const { fake, store } = setup();
    const { version } = await store.save("race", paragraphDoc("base"), null);
    fake.override = (request) => {
      if (request.method !== "PUT") return undefined;
      fake.override = undefined;
      fake.commitFile("vault/race.md", "someone else got there first\n");
      return undefined;
    };
    expect((await rejection(store.save("race", paragraphDoc("mine"), version))).kind).toBe("conflict");
    expect(textOfFile(fake, "vault/race.md")).toBe("someone else got there first\n");
  });

  test("a 409 where the file is unchanged (the branch moved) is unavailable with a short wait, and saving again works", async () => {
    const { fake, store } = setup();
    const { version } = await store.save("moving", paragraphDoc("base"), null);
    fake.movesBranchDuringNextWrite = true;
    const error = await rejection(store.save("moving", paragraphDoc("mine"), version));
    expect(error.kind).toBe("unavailable");
    expect(error.retryAfterMs).toBeGreaterThan(0);
    expect(error.retryAfterMs).toBeLessThanOrEqual(2000);
    const again = await store.save("moving", paragraphDoc("mine"), version);
    expect(textOfFile(fake, "vault/moving.md")).toContain("mine");
    expect(again.version).toBe(blobId(fake.files.get("vault/moving.md")!));
  });

  test("a commit a rule of the branch doesn't allow is forbidden, and the document stays open for editing", async () => {
    const { fake, store } = setup();
    const { version } = await store.save("ruled", paragraphDoc("base"), null);
    for (const message of ["Repository rule violations found\n\nChanges must be made through a pull request.\n\n", "Could not update file: At least 1 approving review is required by reviewers with write access."]) {
      fake.override = (request) => (request.method === "PUT" ? jsonResponse(409, { message }) : undefined);
      expect((await rejection(store.save("ruled", paragraphDoc("mine"), version))).kind).toBe("forbidden");
      expect((await store.load("ruled"))!.isReadOnly).not.toBe(true);
    }
    fake.override = undefined;
    await store.save("ruled", paragraphDoc("mine"), version);
  });

  test("a 409 where the file changed too is still a conflict", async () => {
    const { fake, store } = setup();
    const { version } = await store.save("both", paragraphDoc("base"), null);
    fake.override = (request) => {
      if (request.method !== "PUT") return undefined;
      fake.override = undefined;
      fake.commitFile("vault/both.md", "someone else got there first\n");
      fake.movesBranchDuringNextWrite = true;
      return undefined;
    };
    expect((await rejection(store.save("both", paragraphDoc("mine"), version))).kind).toBe("conflict");
  });

  test("a token() that never returns fails each queued save instead of holding the queue", async () => {
    const fake = createFakeGitHub();
    const { store } = setup({ fake, limits: { requestTimeoutMs: 20 }, store: { token: () => new Promise<string>(() => undefined) } });
    const first = rejection(store.save("hung", paragraphDoc("one"), null));
    const second = rejection(store.save("hung-too", paragraphDoc("two"), null));
    expect((await first).kind).toBe("offline");
    expect((await second).kind).toBe("offline");
    expect(fake.requests.length).toBe(0);
  });

  test("saves of one store run one after another", async () => {
    const fake = createFakeGitHub();
    let inFlight = 0;
    let mostInFlight = 0;
    const slowFetch: typeof fetch = async (input, init) => {
      if (init?.method !== "PUT") return fake.fetch(input, init);
      inFlight++;
      mostInFlight = Math.max(mostInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      try {
        return await fake.fetch(input, init);
      } finally {
        inFlight--;
      }
    };
    const { store } = setup({ fake, store: { fetch: slowFetch } });
    const { version } = await store.save("queued", paragraphDoc("base"), null);
    const first = store.save("queued", paragraphDoc("one"), version);
    const second = store.save("queued", paragraphDoc("two"), version);
    const third = store.save("other", paragraphDoc("three"), null);
    const settled = await Promise.allSettled([first, second, third]);
    expect(mostInFlight).toBe(1);
    expect(settled.map((entry) => entry.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(textOfFile(fake, "vault/queued.md")).toContain("one");
    expect(fake.files.has("vault/other.md")).toBe(true);
  });

  test("a create whose branch vanished between the write and the re-read is not-found", async () => {
    const { fake, store } = setup();
    fake.override = (request) => {
      if (request.method === "PUT") {
        fake.override = (later) => (later.url.pathname.includes("/contents/") || later.url.pathname.includes("/branches/") ? jsonResponse(404, { message: "Not Found" }) : undefined);
        return jsonResponse(409, { message: "branch moved" });
      }
      return undefined;
    };
    expect((await rejection(store.save("vanishing", paragraphDoc("x"), null))).kind).toBe("not-found");
  });

  test("two creates of the same document: the one GitHub refuses (422, sha not supplied) is a conflict", async () => {
    const { fake, store } = setup();
    fake.override = (request) => {
      if (request.method !== "PUT") return undefined;
      fake.override = undefined;
      fake.commitFile("vault/twice.md", "created first\n");
      return undefined;
    };
    expect((await rejection(store.save("twice", paragraphDoc("mine"), null))).kind).toBe("conflict");
    expect(textOfFile(fake, "vault/twice.md")).toBe("created first\n");
  });

  test("a save on a version of a missing document is not-found, and creating over an existing one is a conflict", async () => {
    const { fake, store } = setup();
    expect((await rejection(store.save("nowhere", paragraphDoc("x"), "a".repeat(40)))).kind).toBe("not-found");
    fake.commitFile("vault/there.md", "x\n");
    expect((await rejection(store.save("there", paragraphDoc("x"), null))).kind).toBe("conflict");
  });

  test("a document over the file cap is refused before any write", async () => {
    const { fake, store } = setup({ limits: { maxFileBytes: 2000 } });
    const doc: Doc = { blocks: Array.from({ length: 200 }, (_, at) => ({ id: `b${at}`, type: "paragraph", content: [{ text: "word ".repeat(10) }] })) };
    expect((await rejection(store.save("big", doc, null))).kind).toBe("too-large");
    expect(fake.requests.some((request) => request.method === "PUT")).toBe(false);
  });

  test("a document saved under the Markdown work limit loads again, and one over it is refused before any write", async () => {
    const { fake, store } = setup({ limits: { maxMarkdownWork: 150_000 } });
    const paragraphs = (count: number): Doc => ({ blocks: Array.from({ length: count }, (_, i) => ({ id: `p${i}`, type: "paragraph", content: [{ text: "Short line." }] })) });
    // About 55 work per short paragraph with its id comment: 2500 is 137k, 3400 is 187k.
    await store.save("under", paragraphs(2_500), null);
    expect((await store.load("under"))?.doc.blocks).toHaveLength(2_500);
    expect((await rejection(store.save("over", paragraphs(3_400), null))).kind).toBe("too-large");
    expect(fake.files.has("vault/over.md")).toBe(false);
  });

  test("a file over the Markdown work limit is refused on load as too-large", async () => {
    const { fake, store } = setup({ limits: { maxMarkdownWork: 5_000 } });
    fake.commitFile("vault/dense.md", "*a ".repeat(5_000));
    expect((await rejection(store.load("dense"))).kind).toBe("too-large");
  });

  test("create saves under a fresh draft id", async () => {
    const { fake, store } = setup();
    const one = await store.create!(paragraphDoc("one"));
    const two = await store.create!(paragraphDoc("two"));
    expect(one.documentId).toMatch(/^draft-[0-9a-f]{12}$/);
    expect(one.documentId).not.toBe(two.documentId);
    expect(fake.files.has(`vault/${one.documentId}.md`)).toBe(true);
  });
});

describe("read-only repositories", () => {
  const reader = { permissions: { pull: true, push: false, admin: false } };
  const loadWith = async (access: FakeGitHub["access"], token?: string) => {
    const fake = createFakeGitHub(token === undefined ? {} : { token });
    fake.access = access;
    fake.commitFile("vault/note.md", vaultNote);
    return (await setup({ fake }).store.load("note"))!.isReadOnly;
  };

  test("a document is read-only when the token's user can't push, or the repository is archived", async () => {
    expect(await loadWith(reader)).toBe(true);
    expect(await loadWith({ permissions: { pull: true, push: true }, archived: true })).toBe(true);
    expect(await loadWith({ permissions: { pull: true, push: true } })).toBeUndefined();
  });

  test("an answer that doesn't settle it leaves the document editable", async () => {
    expect(await loadWith({})).toBeUndefined();
    expect(await loadWith({ permissions: { pull: false, push: false } })).toBeUndefined();
    // GitHub's list is about a user, and an app isn't one.
    expect(await loadWith(reader, "ghs_app_installation_token")).toBeUndefined();
  });

  test("a document still loads when the repository's own endpoint fails", async () => {
    const { fake, store } = setup();
    fake.commitFile("vault/note.md", vaultNote);
    fake.override = (request) => (request.url.pathname.endsWith("/vault") ? jsonResponse(500, {}) : undefined);
    expect((await store.load("note"))!.isReadOnly).toBeUndefined();
  });

  test("an answer that is slow or fails holds up only the first load, and a late one still counts", async () => {
    const { fake, store } = setup();
    fake.commitFile("vault/note.md", vaultNote);
    let answer!: (response: Response) => void;
    let asked = 0;
    fake.override = (request) => {
      if (!request.url.pathname.endsWith("/vault")) return undefined;
      asked++;
      return new Promise<Response>((resolve) => (answer = resolve));
    };
    // Well under the 30 seconds a request may take.
    const start = performance.now();
    expect((await store.load("note"))!.isReadOnly).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(10_000);
    expect((await store.load("note"))!.isReadOnly).toBeUndefined();
    expect(asked).toBe(1);

    answer(jsonResponse(200, reader));
    await vi.waitFor(async () => expect((await store.load("note"))!.isReadOnly).toBe(true));
    expect(asked).toBe(1);

    const failing = setup();
    failing.fake.commitFile("vault/note.md", vaultNote);
    failing.fake.override = (request) => (request.url.pathname.endsWith("/vault") ? (asked++, jsonResponse(500, {})) : undefined);
    await failing.store.load("note");
    await failing.store.load("note");
    expect(asked).toBe(2);
  });

  test("GitHub is asked once a minute, and a refused save counts as an answer", async () => {
    let time = 1_000_000;
    const { fake, store } = setup({ store: { now: () => time } });
    fake.commitFile("vault/note.md", vaultNote);
    const asked = (): number => fake.requests.filter((request) => request.url.pathname.endsWith("/vault")).length;
    const loaded = await store.load("note");
    await store.load("note");
    expect(asked()).toBe(1);

    fake.override = (request) => (request.method === "PUT" ? jsonResponse(403, { message: "Resource not accessible by personal access token" }) : undefined);
    expect((await rejection(store.save("note", replaceText(loaded!.doc, 1, "x"), loaded!.version))).kind).toBe("forbidden");
    expect((await store.load("note"))!.isReadOnly).toBe(true);
    expect(asked()).toBe(1);

    time += 60_000;
    expect((await store.load("note"))!.isReadOnly).toBeUndefined();
    expect(asked()).toBe(2);
  });
});

describe("history", () => {
  test("lists the commits that touched a document, newest first, with the actor from the trailers", async () => {
    const agent: Actor = { kind: "agent", id: "scribe", model: "m", runId: "r1" };
    const { fake, store } = setup();
    const first = await store.save("log", paragraphDoc("one"), null);
    await setup({ fake, actor: agent }).store.save("log", paragraphDoc("two"), first.version);
    fake.commitFile("vault/other.md", "unrelated\n");
    const history = await store.listHistory("log", { limit: 10 });
    expect(history.map((entry) => entry.subject)).toEqual(["Update log", "Create log"]);
    expect(history[0]?.actor).toEqual(agent);
    expect(history[1]?.actor).toEqual(editor);
    expect(history[0]?.commit).toMatch(/^[0-9a-f]{40}$/);
    const query = fake.requests.filter((request) => request.url.pathname.endsWith("/commits")).at(-1)?.url.searchParams;
    expect(query?.get("sha")).toBe("main");
    expect(query?.get("path")).toBe("vault/log.md");
    expect(query?.get("per_page")).toBe("10");
  });

  test("the limit is at most 100, and a document with no commits has no history", async () => {
    const { fake, store } = setup();
    expect(await store.listHistory("never-saved", { limit: 100_000 })).toEqual([]);
    expect(fake.requests.at(-1)?.url.searchParams.get("per_page")).toBe("100");
  });

  test("a commit message with a long run of brackets reads within the time budget", async () => {
    const { fake, store } = setup();
    await store.save("brackets", paragraphDoc("x"), null);
    const noisy = "[".repeat(100_000) + "\n\n" + " \n".repeat(20_000) + "Molat-Actor: user:ann";
    fake.override = () => jsonResponse(200, [{ sha: "a".repeat(40), commit: { message: noisy, author: { name: "n", email: "e", date: "d" } } }]);
    await store.listHistory("brackets");
    const { ms, value: history } = await timeFastestAsync(() => store.listHistory("brackets"));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(history[0]?.actor).toEqual({ kind: "user", id: "ann" });
  });

  test("loadAt reads the document as it was, and restore saves it as a new commit on the current version", async () => {
    const { fake, store } = setup();
    const first = await store.save("old", paragraphDoc("first"), null);
    const second = await store.save("old", paragraphDoc("second"), first.version);
    const [latest, original] = await store.listHistory("old");
    const old = await store.loadAt("old", original!.commit);
    expect(JSON.stringify(old?.doc.blocks)).toContain("first");
    expect(old?.version).toBe(first.version);

    expect((await rejection(store.restore("old", original!.commit, first.version))).kind).toBe("conflict");
    const restored = await store.restore("old", original!.commit, second.version);
    expect(restored.version).toBe(first.version);
    expect(fake.commits[0]?.message.split("\n", 1)[0]).toBe(`Restore old to ${original!.commit.slice(0, 8)}`);
    expect(latest?.commit).not.toBe(original?.commit);
  });

  test("loadAt refuses anything but a full commit id, and a commit without the file is null", async () => {
    const { store } = setup();
    await store.save("exists", paragraphDoc("x"), null);
    for (const commit of ["main", "HEAD", "abc123", "../x", "A".repeat(40)]) expect((await rejection(store.loadAt("exists", commit))).kind).toBe("invalid");
    expect(await store.loadAt("exists", "b".repeat(40))).toBeNull();
    expect((await rejection(store.restore("exists", "b".repeat(40), null))).kind).toBe("not-found");
  });
});

describe("listing documents", () => {
  test("lists the Markdown files in the folder as document ids", async () => {
    const { fake, store } = setup();
    fake.commitFile("vault/a.md", "a\n");
    fake.commitFile("vault/notes/b.md", "b\n");
    fake.commitFile("vault/picture.png", "not markdown");
    fake.commitFile("other/c.md", "c\n");
    fake.commitFile("vault/.git/hooks.md", "unsafe id\n");
    expect(await store.listDocuments()).toEqual({ documentIds: ["a", "notes/b"], isTruncated: false });
  });

  test("stops at the limit and says so", async () => {
    const { fake, store } = setup({ limits: { maxListedDocuments: 2 } });
    for (const name of ["a", "b", "c"]) fake.commitFile(`vault/${name}.md`, "x\n");
    expect(await store.listDocuments()).toEqual({ documentIds: ["a", "b"], isTruncated: true });
  });
});

describe("a branch of one's own", () => {
  const onBranch = (fake: FakeGitHub, branch = "ann/setup") => setup({ fake, store: { branch } }).store;
  const posts = (fake: FakeGitHub): string[] => fake.requests.filter(({ method }) => method === "POST").map(({ url }) => url.pathname);

  test("starts where the other branch is, and saves and history stay on it", async () => {
    const fake = createFakeGitHub();
    fake.commitFile("vault/note.md", vaultNote);
    const store = onBranch(fake);
    expect((await rejection(store.load("note"))).kind).toBe("not-found");

    expect(await store.startBranch("main")).toEqual({ isNew: true });
    const opened = await store.load("note");
    await store.save("note", replaceText(opened!.doc, 1, "Edited on the branch."), opened!.version);
    expect(textOfFile(fake, "vault/note.md")).toBe(vaultNote);
    expect(new TextDecoder().decode(fake.branches.get("ann/setup")!.files.get("vault/note.md"))).toContain("Edited on the branch.");
    expect(await store.listHistory("note")).toHaveLength(2);
    expect((await store.listDocuments()).documentIds).toEqual(["note"]);
  });

  test("one that is there is left as it is, also when it appears while it is being made", async () => {
    const fake = createFakeGitHub();
    const store = onBranch(fake);
    await store.startBranch("main");
    await store.save("mine", paragraphDoc("kept"), null);
    expect(await store.startBranch("main")).toEqual({ isNew: false });
    expect(await store.load("mine")).not.toBeNull();

    const other = onBranch(fake, "bob");
    fake.override = ({ method }) => {
      if (method !== "POST") return undefined;
      fake.override = undefined;
      fake.branches.set("bob", { files: new Map(fake.files), commits: [...fake.commits] });
      return undefined;
    };
    expect(await other.startBranch("main")).toEqual({ isNew: false });
  });

  test("with the version someone opened, a new branch starts where the other branch last had it", async () => {
    const fake = createFakeGitHub();
    fake.commitFile("vault/note.md", "One\n");
    const second = fake.commitFile("vault/note.md", vaultNote);
    const other = fake.commitFile("vault/other.md", "Other\n");
    const version = (await onBranch(fake, "main").load("note"))!.version;
    await onBranch(fake, "unchanged").startBranch("main", { documentId: "note", version });
    expect(fake.branches.get("unchanged")!.commits[0]!.sha).toBe(other);

    const newest = fake.commitFile("vault/note.md", "Three\n");
    await onBranch(fake, "changed").startBranch("main", { documentId: "note", version });
    expect(fake.branches.get("changed")!.commits[0]!.sha).toBe(second);

    // Not in the history anymore, or deleted meanwhile and never there.
    await onBranch(fake, "unknown").startBranch("main", { documentId: "note", version: "0".repeat(40) });
    await onBranch(fake, "missing").startBranch("main", { documentId: "nothing", version });
    for (const name of ["unknown", "missing"]) expect(fake.branches.get(name)!.commits[0]!.sha).toBe(newest);
    expect((await rejection(onBranch(fake, "x").startBranch("main", { documentId: "../note", version }))).kind).toBe("invalid");
    expect(fake.branches.has("x")).toBe(false);
  });

  test("a refused branch or pull request says what may be wrong, not that a document changed", async () => {
    const fake = createFakeGitHub();
    fake.commitFile("vault/note.md", vaultNote);
    const store = onBranch(fake);
    fake.override = () => jsonResponse(409, { message: "Git Repository is empty." });
    expect(await rejection(store.startBranch("main"))).toMatchObject({ kind: "invalid", message: expect.stringContaining("no commits yet") });
    fake.override = ({ method }) => (method === "POST" ? jsonResponse(422, { message: "Reference update failed" }) : undefined);
    expect(await rejection(store.startBranch("main"))).toMatchObject({ kind: "invalid", message: expect.stringContaining("didn't make the branch") });
    fake.override = undefined;
    await store.startBranch("main");
    fake.override = ({ method }) => (method === "POST" ? jsonResponse(422, { message: "Validation Failed", errors: [{ field: "base", code: "invalid" }] }) : undefined);
    expect(await rejection(store.openPullRequest("main", { title: "x" }))).toMatchObject({ kind: "invalid", message: expect.stringContaining("didn't open the pull request") });
    // A title counts characters, and half a character is no branch name.
    expect((await rejection(store.openPullRequest("main", { title: "\u{1F600}".repeat(200) }))).kind).toBe("invalid");
    expect((await rejection(store.openPullRequest("main", { title: "\u{1F600}".repeat(257) }))).kind).toBe("too-large");
    expect((await rejection(store.startBranch("a\ud83d"))).kind).toBe("invalid");
  });

  test("a missing or malformed other branch, the store's own, and a token that can't write are refused", async () => {
    const fake = createFakeGitHub();
    const store = onBranch(fake);
    expect((await rejection(store.startBranch("nope"))).kind).toBe("not-found");
    for (const name of ["", "a..b", "a b", ".hidden", "x.lock", "ann/setup", undefined as never]) {
      const before = fake.requests.length;
      expect((await rejection(store.startBranch(name))).kind).toBe("invalid");
      expect((await rejection(store.openPullRequest(name, { title: "x" }))).kind).toBe("invalid");
      expect(fake.requests.length).toBe(before);
    }
    fake.override = ({ method }) => (method === "POST" ? jsonResponse(403, { message: "Resource not accessible by personal access token" }) : undefined);
    expect((await rejection(store.startBranch("main"))).kind).toBe("forbidden");
    expect(fake.branches.has("ann/setup")).toBe(false);
  });

  test("a pull request is opened once, after the saves on their way, and again when it was closed", async () => {
    const fake = createFakeGitHub();
    const store = onBranch(fake);
    await store.startBranch("main");
    const nothing = await rejection(store.openPullRequest("main", { title: "Too early" }));
    expect(nothing).toMatchObject({ kind: "invalid", message: expect.stringContaining("no commits") as string });

    const saving = store.save("note", paragraphDoc("x"), null);
    const opened = await store.openPullRequest("main", { title: " Set up\nthe notes ", body: "Please look." });
    await saving;
    expect(opened).toEqual({ number: 1, url: "https://github.com/acme/vault/pull/1", isNew: true });
    expect(fake.pullRequests).toMatchObject([{ title: "Set up the notes", body: "Please look.", head: "ann/setup", base: "main" }]);

    const before = posts(fake).length;
    expect(await store.openPullRequest("main", { title: "Again" })).toEqual({ ...opened, isNew: false });
    expect(posts(fake)).toHaveLength(before);
    fake.pullRequests[0]!.state = "closed";
    expect(await store.openPullRequest("main", { title: "Again" })).toMatchObject({ number: 2, isNew: true });
  });

  test("a pull request someone opened meanwhile is returned", async () => {
    const fake = createFakeGitHub();
    const store = onBranch(fake);
    await store.startBranch("main");
    await store.save("note", paragraphDoc("x"), null);
    let lists = 0;
    fake.override = ({ method, url }) => {
      if (method !== "GET" || !url.pathname.endsWith("/pulls") || lists++ > 0) return undefined;
      fake.pullRequests.push({ number: 7, title: "Theirs", body: "", head: "ann/setup", base: "main", state: "open" });
      return jsonResponse(200, []);
    };
    expect(await store.openPullRequest("main", { title: "Mine" })).toMatchObject({ number: 7, isNew: false });
  });

  test("pull requests of other branches, of a fork, or without a usable address are not taken for it", async () => {
    const fake = createFakeGitHub();
    const store = onBranch(fake);
    await store.startBranch("main");
    await store.save("note", paragraphDoc("x"), null);
    const listed = (patch: Record<string, unknown>) => ({ number: 9, state: "open", html_url: "https://github.com/acme/vault/pull/9", head: { ref: "ann/setup", repo: { id: 1 } }, base: { ref: "main", repo: { id: 1 } }, ...patch });
    fake.override = ({ method, url }) =>
      method === "GET" && url.pathname.endsWith("/pulls")
        ? jsonResponse(200, [
            null,
            listed({ state: "closed" }),
            listed({ head: { ref: "other", repo: { id: 1 } } }),
            listed({ base: { ref: "release", repo: { id: 1 } } }),
            listed({ head: { ref: "ann/setup", repo: { id: 2 } } }),
            listed({ head: { ref: "ann/setup", repo: null } }),
            listed({ html_url: "javascript:alert(1)" }),
            listed({ number: "9" }),
          ])
        : undefined;
    expect(await store.openPullRequest("main", { title: "Mine" })).toMatchObject({ number: 1, isNew: true });
    fake.override = ({ method }) => (method === "POST" ? jsonResponse(201, { number: 3, html_url: "http://example.com/3" }) : undefined);
    fake.pullRequests.length = 0;
    expect((await rejection(store.openPullRequest("main", { title: "Mine" }))).kind).toBe("unavailable");
  });

  test("a title or text GitHub wouldn't take is refused before any request", async () => {
    const fake = createFakeGitHub();
    const store = onBranch(fake);
    expect((await rejection(store.openPullRequest("main", { title: " \n " }))).kind).toBe("invalid");
    expect((await rejection(store.openPullRequest("main", { title: "x".repeat(257) }))).kind).toBe("too-large");
    expect((await rejection(store.openPullRequest("main", { title: "x", body: "x".repeat(65_537) }))).kind).toBe("too-large");
    expect(fake.requests).toEqual([]);
  });
});

describe("document ids", () => {
  test.each(["../escape", "/absolute", "a/../b", "a//b", ".git/config", ".GIT/config", "git~1/x", "a\\b", "c:x", "", "ends-with-dot.", ".molat-x", "a\u0000b"])(
    "%j is refused before any request",
    async (documentId) => {
      const { fake, store } = setup();
      expect((await rejection(store.load(documentId))).kind).toBe("invalid");
      expect((await rejection(store.save(documentId, paragraphDoc("x"), null))).kind).toBe("invalid");
      expect((await rejection(store.listHistory(documentId))).kind).toBe("invalid");
      expect(fake.requests).toHaveLength(0);
    },
  );

  test("characters that mean something in a URL stay in the path", async () => {
    const { fake, store } = setup();
    await store.save("what? #1 100%", paragraphDoc("x"), null);
    const request = fake.requests[0]!;
    expect(request.url.pathname).toBe("/repos/acme/vault/contents/vault/what%3F%20%231%20100%25.md");
    expect(request.url.search).toBe("?ref=main");
    expect(fake.files.has("vault/what? #1 100%.md")).toBe(true);
  });

  test("options that would leave the folder or the repository are refused when the store is made", () => {
    const fake = createFakeGitHub();
    const base = { owner: "acme", repo: "vault", branch: "main", token: fake.token, actor: editor, fetch: fake.fetch };
    expect(() => createGitHubStore({ ...base, folder: "../up" })).toThrow();
    expect(() => createGitHubStore({ ...base, folder: "/abs" })).toThrow();
    expect(() => createGitHubStore({ ...base, owner: "a/b" })).toThrow(RangeError);
    expect(() => createGitHubStore({ ...base, repo: ".." })).toThrow(RangeError);
    expect(() => createGitHubStore({ ...base, branch: "a..b" })).toThrow(RangeError);
    expect(() => createGitHubStore({ ...base, branch: "x y" })).toThrow(RangeError);
    for (const name of [".hidden", "a/.b", "topic.lock", "a/b.lock/c"]) {
      expect(() => createGitHubStore({ ...base, branch: name }), name).toThrow(RangeError);
    }
    expect(() => createGitHubStore({ ...base, branch: "release/v1.2" })).not.toThrow();
    expect(() => createGitHubStore({ ...base, apiBaseUrl: "http://api.github.com" })).toThrow(RangeError);
    expect(() => createGitHubStore({ ...base, apiBaseUrl: "https://user:pass@api.github.com" })).toThrow(RangeError);
    expect(() => createGitHubStore({ ...base, limits: { maxFileBytes: 2 * 1024 * 1024 } })).toThrow(RangeError);
  });
});

describe("errors from the API", () => {
  const load = async (answer: Response | (() => Response), limits?: Partial<GitHubLimits>, now?: () => number) => {
    const { fake, store } = setup({ ...(limits ? { limits } : {}), ...(now ? { store: { now } } : {}) });
    fake.override = () => (typeof answer === "function" ? answer() : answer.clone());
    return rejection(store.load("any"));
  };
  const answer = (status: number, headers: Record<string, string> = {}, message = "x") => jsonResponse(status, { message }, headers);

  test.each<[string, Response, BackendErrorKind, number | undefined]>([
    ["401", answer(401), "unauthorized", undefined],
    ["403", answer(403, {}, "Resource not accessible by integration"), "forbidden", undefined],
    ["451", answer(451), "forbidden", undefined],
    ["403 with no requests left", answer(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1030" }), "rate-limited", 30_000],
    ["403 with retry-after", answer(403, { "retry-after": "12" }), "rate-limited", 12_000],
    ["403 secondary rate limit", answer(403, {}, "You have exceeded a secondary rate limit."), "rate-limited", 60_000],
    ["429", answer(429), "rate-limited", 60_000],
    ["429 with retry-after", answer(429, { "retry-after": "5" }), "rate-limited", 5_000],
    ["429 with a reset far away", answer(429, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "999999999999" }), "rate-limited", 3_600_000],
    ["413", answer(413), "too-large", undefined],
    ["400", answer(400), "invalid", undefined],
    ["422", answer(422), "invalid", undefined],
    ["418", answer(418), "invalid", undefined],
    ["500", answer(500), "unavailable", undefined],
    ["503 with retry-after", answer(503, { "retry-after": "7" }), "unavailable", 7_000],
  ])("%s", async (_name, response, kind, retryAfterMs) => {
    const error = await load(response, undefined, () => 1_000_000);
    expect(error.kind).toBe(kind);
    expect(error.retryAfterMs).toBe(retryAfterMs);
  });

  test("a connection that fails is offline, and a request that never answers is offline after the timeout", async () => {
    const { fake, store } = setup({ limits: { requestTimeoutMs: 50 } });
    fake.override = () => Promise.reject(new TypeError("fetch failed"));
    expect((await rejection(store.load("any"))).kind).toBe("offline");
    fake.override = () => new Promise<Response>(() => undefined);
    expect((await rejection(store.load("any"))).kind).toBe("offline");
  });

  test("a body that stalls after the headers is offline after the timeout", async () => {
    const { fake, store } = setup({ limits: { requestTimeoutMs: 50 } });
    fake.override = () => new Response(new ReadableStream({ start: () => undefined }), { status: 200 });
    expect((await rejection(store.load("any"))).kind).toBe("offline");
  });

  test("a missing file is null, a missing branch is not-found, and a missing branch is not mistaken for a missing file", async () => {
    const { fake, store } = setup();
    expect(await store.load("nothing")).toBeNull();
    const wrongBranch = createGitHubStore({ owner: fake.owner, repo: fake.repo, branch: "gone", token: fake.token, actor: editor, fetch: fake.fetch });
    expect((await rejection(wrongBranch.load("nothing"))).kind).toBe("not-found");
    expect((await rejection(wrongBranch.save("nothing", paragraphDoc("x"), null))).kind).toBe("not-found");
  });

  test("a branch deleted while the store is in use makes loads not-found again", async () => {
    const { fake, store } = setup();
    expect(await store.load("nothing")).toBeNull();
    fake.override = (request) => (request.url.pathname.includes("/contents/") || request.url.pathname.includes("/branches/") ? jsonResponse(404, { message: "Not Found" }) : undefined);
    expect((await rejection(store.load("nothing"))).kind).toBe("not-found");
  });

  test("a rejected save is mapped too: 401, 403 and 404 on the write", async () => {
    for (const [status, kind] of [[401, "unauthorized"], [403, "forbidden"], [404, "not-found"], [413, "too-large"]] as const) {
      const { fake, store } = setup();
      fake.override = (request) => (request.method === "PUT" ? jsonResponse(status, { message: "x" }) : undefined);
      expect((await rejection(store.save("doc", paragraphDoc("x"), null))).kind).toBe(kind);
    }
  });
});

describe("the token", () => {
  test("goes only in the Authorization header, only to the API's origin, and appears in no error message", async () => {
    const { fake, store } = setup();
    await store.save("a", paragraphDoc("x"), null);
    await store.load("a");
    await store.listHistory("a");
    await store.listDocuments();
    for (const request of fake.requests) {
      expect(request.url.origin).toBe("https://api.github.com");
      expect(request.headers.authorization).toBe(`Bearer ${fake.token}`);
      expect(request.url.toString()).not.toContain(fake.token);
      expect(JSON.stringify(request.body ?? {})).not.toContain(fake.token);
    }
    fake.override = () => jsonResponse(403, { message: `no access for ${fake.token}` });
    const error = await rejection(store.load("a"));
    expect(`${error.message} ${error.stack ?? ""} ${String(error.cause ?? "")}`).not.toContain(fake.token);
  });

  test("a GitHub Enterprise address keeps the same rules", async () => {
    const fake = createFakeGitHub();
    const calls: string[] = [];
    const enterprise = createGitHubStore({
      owner: fake.owner,
      repo: fake.repo,
      branch: fake.branch,
      token: fake.token,
      actor: editor,
      apiBaseUrl: "https://ghe.example.com/api/v3/",
      fetch: (input, init) => {
        const url = new URL(String(input));
        calls.push(url.origin + url.pathname);
        return fake.fetch(`https://api.github.com${url.pathname.replace("/api/v3", "")}${url.search}`, init);
      },
    });
    await enterprise.save("a", paragraphDoc("x"), null);
    expect(calls.every((call) => call.startsWith("https://ghe.example.com/api/v3/repos/acme/vault/contents/"))).toBe(true);
  });

  test("a function gives the current token on each request; one that is not a plain header value is unauthorized before any request", async () => {
    const fake = createFakeGitHub();
    let calls = 0;
    const store = createGitHubStore({ owner: "acme", repo: "vault", branch: "main", token: () => (++calls, fake.token), actor: editor, fetch: fake.fetch });
    await store.load("x");
    expect(calls).toBeGreaterThan(0);
    for (const bad of ["tok\r\nX-Injected: 1", "has space", "", () => Promise.reject(new Error("no token"))]) {
      const failing = createGitHubStore({ owner: "acme", repo: "vault", branch: "main", token: bad as never, actor: editor, fetch: fake.fetch });
      const before = fake.requests.length;
      expect((await rejection(failing.load("x"))).kind).toBe("unauthorized");
      expect(fake.requests.length).toBe(before);
    }
  });
});

describe("redirects", () => {
  test("a redirect to another host is not followed, and the token is not sent there", async () => {
    const { fake, store } = setup();
    fake.override = () => new Response(null, { status: 301, headers: { location: "https://evil.example/steal" } });
    const error = await rejection(store.load("a"));
    expect(error.kind).toBe("unavailable");
    expect(fake.requests.filter(isContentsRead)).toHaveLength(1);
    expect(fake.requests.every((request) => request.url.origin === "https://api.github.com")).toBe(true);
  });

  test("a redirect to the same origin is followed, a few times at most; a write is repeated only for 307 and 308", async () => {
    const { fake, store } = setup();
    fake.commitFile("vault/moved.md", "x\n");
    let hops = 0;
    fake.override = (request) => {
      if (request.url.searchParams.get("hop") === null && request.method === "GET" && isContentsRead(request) && hops === 0) {
        hops++;
        return new Response(null, { status: 301, headers: { location: `${request.url.toString()}&hop=1` } });
      }
      return undefined;
    };
    expect((await store.load("moved"))?.version).toBe(blobId(encoder.encode("x\n")));

    fake.override = (request) => new Response(null, { status: 302, headers: { location: `${request.url.toString()}&again=1` } });
    expect((await rejection(store.load("moved"))).kind).toBe("unavailable");

    fake.override = (request) => (request.method === "PUT" ? new Response(null, { status: 301, headers: { location: request.url.toString() } }) : undefined);
    expect((await rejection(store.save("fresh", paragraphDoc("x"), null))).kind).toBe("unavailable");
  });
});

describe("hostile answers", () => {
  const timed = async (run: () => Promise<unknown>): Promise<{ readonly error: BackendError; readonly ms: number }> => {
    await rejection(run());
    const { ms, value: error } = await timeFastestAsync(() => rejection(run()));
    return { error, ms };
  };

  test("an endless body is cut at the byte limit, not read to its end", async () => {
    const { fake, store } = setup({ limits: { maxResponseBytes: 1024 * 1024 } });
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let pulled = 0;
    let isCancelled = false;
    fake.override = (request) => {
      if (!isContentsRead(request)) return undefined;
      pulled = 0;
      isCancelled = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += chunk.length;
            controller.enqueue(chunk);
          },
          cancel() {
            isCancelled = true;
          },
        }),
        { status: 200 },
      );
    };
    const { error, ms } = await timed(() => store.load("any"));
    expect(error.kind).toBe("unavailable");
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(isCancelled).toBe(true);
    expect(pulled).toBeLessThan(1024 * 1024 * 4);
  });

  test("a declared length over the limit is refused without reading the body", async () => {
    const { fake, store } = setup({ limits: { maxResponseBytes: 1024 } });
    fake.override = () => new Response("{}", { status: 200, headers: { "content-length": "99999999999" } });
    expect((await rejection(store.load("any"))).kind).toBe("unavailable");
  });

  test("an error body that is huge is ignored, and the status still decides", async () => {
    const { fake, store } = setup();
    fake.override = () => new Response("x".repeat(5_000_000), { status: 401 });
    expect((await rejection(store.load("any"))).kind).toBe("unauthorized");
  });

  test.each([
    ["200 KB of open brackets", "[".repeat(200_000)],
    ["deep objects", '{"a":'.repeat(40) + "1" + "}".repeat(40)],
    ["not JSON", "<html>bad gateway</html>"],
    ["an empty body", ""],
    ["truncated JSON", '{"type":"file","sha":'],
  ])("%s is unavailable, within the time budget", async (_name, body) => {
    const { fake, store } = setup();
    fake.override = () => new Response(body, { status: 200 });
    const { error, ms } = await timed(() => store.load("any"));
    expect(error.kind).toBe("unavailable");
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  test("brackets inside JSON strings don't count as nesting", async () => {
    const { fake, store } = setup();
    fake.override = (request) => (isContentsRead(request) ? fileAnswer("[[[[ text\n", { path: "[".repeat(5000) }) : undefined);
    expect((await store.load("any"))?.doc.blocks).toHaveLength(1);
  });

  test.each<[string, Record<string, unknown>, BackendErrorKind]>([
    ["base64 with characters outside the alphabet", { content: "!!!!not base64!!!!" }, "unavailable"],
    ["base64 with the wrong padding", { content: "QUJD=" }, "unavailable"],
    ["base64 of the wrong length for its size", { content: "QUJD", size: 99 }, "unavailable"],
    ["a file id that doesn't match the bytes", { sha: "c".repeat(40) }, "unavailable"],
    ["a file id that isn't an id", { sha: "../../x" }, "unavailable"],
    ["a size that isn't a number", { size: "9" }, "unavailable"],
    ["a negative size", { size: -1 }, "unavailable"],
    ["a size over the cap", { size: 10_000_000 }, "too-large"],
    ["content that isn't inline", { encoding: "none", content: "" }, "unavailable"],
    ["content that isn't text", { content: 12 }, "unavailable"],
    ["a symbolic link", { type: "symlink" }, "invalid"],
    ["a submodule", { type: "submodule" }, "invalid"],
    ["a folder", { type: "dir" }, "invalid"],
  ])("%s", async (_name, patch, kind) => {
    const { fake, store } = setup();
    fake.override = (request) => (isContentsRead(request) ? fileAnswer("ABC", patch) : undefined);
    expect((await rejection(store.load("any"))).kind).toBe(kind);
  });

  test("a listing of a folder where a file was expected, and answers of the wrong shape", async () => {
    const { fake, store } = setup();
    fake.override = (request) => (isContentsRead(request) ? jsonResponse(200, [{ type: "file" }]) : undefined);
    expect((await rejection(store.load("any"))).kind).toBe("invalid");
    for (const wrong of [null, 5, "text", [], { tree: "no" }]) {
      fake.override = () => jsonResponse(200, wrong);
      expect((await rejection(store.listDocuments())).kind).toBe("unavailable");
    }
    for (const wrong of [null, 5, "text"]) {
      fake.override = () => jsonResponse(200, wrong);
      expect((await rejection(store.save("any", paragraphDoc("x"), null))).kind).toBe("unavailable");
    }
    fake.override = (request) => (request.method === "PUT" ? jsonResponse(200, { __proto__: null, content: { sha: 5 } }) : undefined);
    expect((await rejection(store.save("any", paragraphDoc("y"), null))).kind).toBe("unavailable");
  });

  test("a save whose answer has no file id is unavailable, not a made-up version", async () => {
    const { fake, store } = setup();
    fake.override = (request) => (request.method === "PUT" ? jsonResponse(201, { content: {} }) : undefined);
    expect((await rejection(store.save("any", paragraphDoc("x"), null))).kind).toBe("unavailable");
  });

  test("a response with an inherited-looking field name doesn't resolve to a built-in", async () => {
    const { fake, store } = setup();
    fake.override = (request) => (isContentsRead(request) ? new Response('{"constructor":{"type":"file"},"__proto__":{"type":"file","sha":"' + "a".repeat(40) + '"}}', { status: 200 }) : undefined);
    expect((await rejection(store.load("any"))).kind).toBe("invalid");
  });

  const hostileFiles: Record<string, string> = {
    "unclosed emphasis": "*a ".repeat(10_000),
    "unclosed underscores": "_a ".repeat(10_000),
    "unclosed comments": "<!--".repeat(30_000),
    "unmatched brackets": "[".repeat(20_000),
    "unmatched links": "[a](".repeat(3_000),
    "deep quotes": "> ".repeat(100_000) + "x",
    "unclosed block openers": "<!-- block:callout -->\n\n".repeat(3_000),
  };

  test.each(Object.entries(hostileFiles))("a repository file of %s reads within the time budget, as a document or as a BackendError", async (name, text) => {
    const { fake, store } = setup();
    fake.commitFile("vault/hostile.md", text);
    const outcome = async (): Promise<string> => {
      try {
        return (await store.load("hostile")) === null ? "missing" : "loaded";
      } catch (error) {
        if (isBackendError(error) && ["too-large", "invalid"].includes(error.kind)) return error.kind;
        throw error;
      }
    };
    await outcome();
    const { ms, value: result } = await timeFastestComputing(outcome);
    expect(result, name).not.toBe("missing");
    expect(ms, name).toBeLessThan(timeBudgetMs());
  });

  test("a repository file over the cap is refused before it is parsed", async () => {
    const { fake, store } = setup({ limits: { maxFileBytes: 100_000 } });
    fake.commitFile("vault/hostile.md", "*a ".repeat(100_000));
    expect((await rejection(store.load("hostile"))).kind).toBe("too-large");
  });
});
