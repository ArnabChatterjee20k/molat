// The rules between an editor and an UpdateChannel that a browser test can't reach: a restore, access, a first opening.
import "fake-indexeddb/auto";
import { BackendError, type Backend, type UpdateChannel } from "@molat/backend";
import { createMemoryBackend, type MemoryBackend } from "@molat/backend-conformance";
import type { Doc, Editor } from "@molat/engine";
import { clearLocalCopy } from "@molat/offline";
import { afterEach, expect, it, vi } from "vitest";
import { openRealtime, type RealtimeDocument } from "../../src/backend/open-realtime.ts";

const starter: Doc = { blocks: [{ id: "p", type: "paragraph", content: [{ text: "Start" }] }] };
const opened: RealtimeDocument[] = [];
let documentCount = 0;
let documentId = "";

afterEach(async () => {
  for (const document of opened.splice(0)) await document.close();
});

async function open(memory: MemoryBackend, userId: string, change: Partial<Backend> = {}): Promise<RealtimeDocument> {
  const document = await openRealtime({ ...memory.backend({ actor: { kind: "user", id: userId } }), ...change }, documentId, { starter, catchUpEveryMs: 50 });
  opened.push(document);
  return document;
}

function newDocument(): void {
  documentId = `collaborative-${++documentCount}`;
}

function type(editor: Editor, text: string): void {
  const result = editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text }] }], actor: editor.actor });
  if (!result.ok) throw new Error(result.error.message);
}

const textOf = (document: RealtimeDocument): string[] => document.editor.doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));

it("shows the starter once when two people open a new document at the same moment", async () => {
  newDocument();
  const memory = createMemoryBackend();
  const [ada, grace] = await Promise.all([open(memory, "ada"), open(memory, "grace")]);
  type(ada!.editor, "a ");
  type(grace!.editor, "g ");
  await vi.waitFor(() => expect(ada!.pendingChanges + grace!.pendingChanges).toBe(0));
  await vi.waitFor(() => expect(textOf(ada!)).toEqual(textOf(grace!)));
  expect(textOf(ada!)).toHaveLength(1);
  expect(textOf(ada!)[0]).toMatch(/^(a g |g a )Start$/);
});

it.each(["while open", "while closed"])("sends again what a restored backup lacks, deletions too, when restored %s", async (when) => {
  newDocument();
  const memory = createMemoryBackend();
  const ada = await open(memory, "ada");
  await vi.waitFor(() => expect(ada.status).toBe("synced"));
  const backup = await memory.backup(documentId);
  type(ada.editor, "kept ");
  ada.editor.apply({ ops: [{ type: "remove_inline", blockId: "p", offset: 5, length: 5 }], actor: ada.editor.actor });
  await vi.waitFor(() => expect(ada.pendingChanges).toBe(0));
  const before = textOf(ada);

  if (when === "while closed") await ada.close();
  await backup.restore();
  if (when === "while closed") await open(memory, "ada");

  await vi.waitFor(async () => {
    const reader = await open(memory, "grace");
    expect(textOf(reader)).toEqual(before);
  }, 5000);
});

it("sends nothing on opening a document the backend has all of", async () => {
  newDocument();
  const memory = createMemoryBackend();
  const ada = await open(memory, "ada");
  type(ada.editor, "a ");
  // Yjs sends every deletion again in a diff, so a document with one is the case that matters.
  ada.editor.apply({ ops: [{ type: "remove_inline", blockId: "p", offset: 0, length: 1 }], actor: ada.editor.actor });
  await vi.waitFor(() => expect(ada.status).toBe("synced"));
  await ada.close();

  const sent: Uint8Array[] = [];
  const updates = (id: string): UpdateChannel => {
    const channel = memory.backend({ actor: { kind: "user", id: "ada" } }).updates!(id);
    const send = channel.send.bind(channel);
    channel.send = (update) => (sent.push(update), send(update));
    return channel;
  };
  const again = await open(memory, "ada", { updates });
  await vi.waitFor(() => expect(again.status).toBe("synced"));
  expect(sent).toEqual([]);
});

it("opens read-only for a reader, and shows them the edits of others", async () => {
  newDocument();
  const memory = createMemoryBackend({ accessFor: (actor) => (actor.id === "reader" ? "read" : "edit") });
  await expect(open(memory, "reader")).rejects.toMatchObject({ kind: "not-found" });
  const ada = await open(memory, "ada");
  await vi.waitFor(() => expect(ada.status).toBe("synced"));
  const reader = await open(memory, "reader");
  expect(reader.isReadOnly).toBe(true);
  type(ada.editor, "hello ");
  await vi.waitFor(() => expect(textOf(reader)).toEqual(["hello Start"]));
});

it("keeps edits made after losing write access, and sends them all once it is back", async () => {
  newDocument();
  let access: "edit" | "read" = "edit";
  const memory = createMemoryBackend({ accessFor: (actor) => (actor.id === "ada" ? access : "edit") });
  const ada = await open(memory, "ada");
  const grace = await open(memory, "grace");
  await vi.waitFor(() => expect(ada.status).toBe("synced"));
  access = "read";
  await memory.restart();
  await vi.waitFor(() => expect(ada.isReadOnly).toBe(true));
  type(ada.editor, "waiting ");
  await vi.waitFor(() => expect(ada.error?.code).toBe("read-only"));

  access = "edit";
  await memory.restart();
  await vi.waitFor(() => expect(ada.isReadOnly).toBe(false));
  type(ada.editor, "later ");
  await vi.waitFor(() => expect(textOf(grace)).toEqual(["later waiting Start"]));
  expect(ada.error).toBeNull();
});

it("says that edits are refused before the channel states the lost access, and stops saying it once they are sent", async () => {
  newDocument();
  let isRefused = false;
  const memory = createMemoryBackend();
  const updates = (id: string): UpdateChannel => {
    const channel = memory.backend({ actor: { kind: "user", id: "ada" } }).updates!(id);
    const send = channel.send.bind(channel);
    channel.send = (update) => (isRefused ? Promise.reject(new BackendError("forbidden", "the backend answered 403")) : send(update));
    return channel;
  };
  const ada = await open(memory, "ada", { updates });
  await vi.waitFor(() => expect(ada.status).toBe("synced"));
  isRefused = true;
  type(ada.editor, "waiting ");
  await vi.waitFor(() => expect(ada.error?.code).toBe("read-only"));
  expect([ada.status, ada.isReadOnly, ada.pendingChanges]).toEqual(["error", true, 1]);

  isRefused = false;
  type(ada.editor, "later ");
  await vi.waitFor(() => expect(ada.status).toBe("synced"));
  expect([ada.error, ada.isReadOnly]).toEqual([null, false]);
  const grace = await open(memory, "grace");
  expect(textOf(grace)).toEqual(["later waiting Start"]);
});

it("refuses to delete the copy on sign-out while it holds edits the backend doesn't have", async () => {
  newDocument();
  const memory = createMemoryBackend();
  let isDown = false;
  const updates = (id: string): UpdateChannel => {
    const channel = memory.backend({ actor: { kind: "user", id: "ada" } }).updates!(id);
    const send = channel.send.bind(channel);
    channel.send = (update) => (isDown ? Promise.reject(new BackendError("offline", "down")) : send(update));
    return channel;
  };
  const ada = await open(memory, "ada", { updates });
  await vi.waitFor(() => expect(ada.status).toBe("synced"));
  const signOut = () => clearLocalCopy({ documentId }, { databaseName: "molat-user-ada" });
  isDown = true;
  type(ada.editor, "unsent ");
  await ada.close();
  await expect(signOut()).rejects.toMatchObject({ code: "pending-changes", documentIds: [documentId] });

  isDown = false;
  const again = await open(memory, "ada", { updates });
  expect(textOf(again)).toEqual(["unsent Start"]);
  await vi.waitFor(() => expect(again.pendingChanges).toBe(0));
  await again.close();
  await signOut();
});

it("rejects with the backend's own error for someone without access", async () => {
  newDocument();
  const memory = createMemoryBackend({ accessFor: () => "none" });
  await expect(open(memory, "outsider")).rejects.toMatchObject({ kind: "forbidden" });
});

it.each([true, false])("an edit arrives with the actor of whoever made it only when the backend checked who they are (%s)", async (isIdentityVerified) => {
  newDocument();
  const memory = createMemoryBackend({ isIdentityVerified });
  const ada = await open(memory, "ada");
  const grace = await open(memory, "grace");
  await vi.waitFor(() => expect([ada.status, grace.status, ada.peers.length]).toEqual(["synced", "synced", 1]));
  const heard: unknown[] = [];
  ada.editor.subscribe((change) => heard.push([change.actor, change.isRemote]));
  type(grace.editor, "g ");
  await vi.waitFor(() => expect(textOf(ada)).toEqual(["g Start"]));
  expect(heard).toEqual([[isIdentityVerified ? { kind: "user", id: "grace" } : { kind: "system", id: "sync" }, true]]);
});

it("sends a refused edit again by itself, so the document can be edited once the access is back", async () => {
  newDocument();
  let isRefused = false;
  const memory = createMemoryBackend();
  const updates = (id: string): UpdateChannel => {
    const channel = memory.backend({ actor: { kind: "user", id: "ada" } }).updates!(id);
    const send = channel.send.bind(channel);
    channel.send = (update) => (isRefused ? Promise.reject(new BackendError("forbidden", "403")) : send(update));
    return channel;
  };
  const ada = await open(memory, "ada", { updates });
  await vi.waitFor(() => expect(ada.status).toBe("synced"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    isRefused = true;
    type(ada.editor, "mine ");
    await vi.waitFor(() => expect(ada.isReadOnly).toBe(true));
    isRefused = false;
    await vi.advanceTimersByTimeAsync(31_000);
    await vi.waitFor(() => expect([ada.isReadOnly, ada.pendingChanges]).toEqual([false, 0]));
  } finally {
    vi.useRealTimers();
  }
});

it("closing rejects when this browser couldn't keep the last edit", async () => {
  newDocument();
  const memory = createMemoryBackend();
  const ada = await openRealtime(memory.backend({ actor: { kind: "user", id: "ada" } }), documentId, { starter });
  await vi.waitFor(() => expect(ada.status).toBe("synced"));
  const add = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(() => {
    throw new DOMException("no room", "QuotaExceededError");
  });
  try {
    type(ada.editor, "lost ");
    await expect(ada.close()).rejects.toMatchObject({ name: "DocumentError", code: "storage-full", isKeptInBrowser: false });
  } finally {
    add.mockRestore();
  }
});
