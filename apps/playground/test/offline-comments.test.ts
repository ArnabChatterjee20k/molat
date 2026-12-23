import { commentLimits, type CommentStore } from "@molat/backend";
import { createMemoryBackend } from "@molat/backend/memory";
import { expect, test, vi } from "vitest";
import * as Y from "yjs";
import { CopyConnection } from "../../landing-demo/src/copy-connection.ts";
import { OfflineComments } from "../src/offline-comments.ts";

const documentId = "doc-1";
const ana = { kind: "user", id: "ana" } as const;

async function anaAndBen() {
  const backend = createMemoryBackend();
  const connection = new CopyConnection(new Y.Doc(), new Y.Doc());
  const ben: CommentStore = backend.backend({ actor: { kind: "user", id: "ben" } }).comments!;
  const comments = new OfflineComments(backend.backend({ actor: ana }).comments!, documentId, ana, connection);
  const { id } = await comments.create(documentId, { quote: "brave", blockId: "p1" }, "First");
  const bodies = async (store: CommentStore) => (await store.get(id))!.comments.map((comment) => comment.body);
  return { connection, comments, ben, id, bodies };
}

test("replies and resolving wait while offline, and are sent once and in order on the return", async () => {
  const { connection, comments, ben, id, bodies } = await anaAndBen();
  const pushed: number[] = [];
  comments.subscribe(documentId, (threads) => pushed.push(threads[0]!.comments.length));
  connection.goOffline();
  await comments.reply(id, "Second");
  await comments.resolve(id, true);
  await comments.reply(id, "Third");
  await ben.reply(id, "From Ben");
  expect(comments.waitingCount).toBe(3);
  expect(await bodies(comments)).toEqual(["First", "Second", "Third"]);
  expect((await comments.list(documentId))[0]!.isResolved).toBe(true);
  expect(await bodies(ben)).toEqual(["First", "From Ben"]);
  expect((await ben.get(id))!.isResolved).toBe(false);

  connection.goOnline();
  // Reading waits for the sends, so it already shows them.
  expect(await bodies(comments)).toEqual(["First", "From Ben", "Second", "Third"]);
  expect((await ben.get(id))!.isResolved).toBe(true);
  expect(comments.waitingCount).toBe(0);
  // Once when the connection was cut, once when everything was sent.
  expect(pushed).toEqual([1, 4]);
});

test("what Ben writes and resolves is pushed while online, and not while offline", async () => {
  const { connection, comments, ben, id } = await anaAndBen();
  const pushed: [number, boolean][] = [];
  const stop = comments.subscribe(documentId, (threads) => pushed.push([threads[0]!.comments.length, threads[0]!.isResolved]));
  await ben.reply(id, "From Ben");
  await ben.resolve(id, true);
  expect(pushed).toEqual([[2, false], [2, true]]);

  connection.goOffline();
  await vi.waitFor(() => expect(pushed).toHaveLength(3));
  await ben.resolve(id, false);
  expect(pushed.at(-1)).toEqual([2, true]);
  connection.goOnline();
  await vi.waitFor(() => expect(pushed.at(-1)).toEqual([2, false]));

  const count = pushed.length;
  stop();
  await ben.resolve(id, true);
  expect(pushed).toHaveLength(count);
});

/** The server Ana writes to, taking its time: each write waits for `letThrough`. */
async function slowServer() {
  const backend = createMemoryBackend();
  const connection = new CopyConnection(new Y.Doc(), new Y.Doc());
  const server: CommentStore = backend.backend({ actor: ana }).comments!;
  const { id } = await server.create(documentId, { quote: "brave", blockId: "p1" }, "First");
  const held: (() => void)[] = [];
  const turn = () => new Promise<void>((resolve) => held.push(resolve));
  const slow: CommentStore = {
    ...server,
    reply: async (thread, body) => (await turn(), server.reply(thread, body)),
    resolve: async (thread, isResolved) => (await turn(), server.resolve(thread, isResolved)),
  };
  const comments = new OfflineComments(slow, documentId, ana, connection);
  const pushed: string[][] = [];
  comments.subscribe(documentId, (threads) => pushed.push(threads[0]!.comments.map((comment) => comment.body)));
  const letThrough = async () => {
    await vi.waitFor(() => expect(held).toHaveLength(1));
    held.shift()!();
  };
  const bodies = async (store: CommentStore) => (await store.get(id))!.comments.map((comment) => comment.body);
  return { connection, comments, server, id, held, bodies, letThrough, pushed };
}

test("a connection that drops while replies are being sent leaves every one of them in view, and sends the rest once, in order", async () => {
  const { connection, comments, server, id, held, bodies, letThrough, pushed } = await slowServer();
  connection.goOffline();
  await comments.reply(id, "A");
  await comments.reply(id, "B");
  await comments.resolve(id, true);
  connection.goOnline();
  // Dropped with A on its way: A still arrives, B and the resolve stay behind.
  await vi.waitFor(() => expect(held).toHaveLength(1));
  connection.goOffline();
  await letThrough();
  expect(await bodies(comments)).toEqual(["First", "A", "B"]);
  expect((await comments.list(documentId))[0]!.isResolved).toBe(true);
  // The panel is told the same.
  expect(pushed.at(-1)).toEqual(["First", "A", "B"]);
  expect(comments.waitingCount).toBe(2);
  expect(await bodies(server)).toEqual(["First", "A"]);
  await comments.reply(id, "C");
  expect(await bodies(comments)).toEqual(["First", "A", "B", "C"]);

  connection.goOnline();
  for (let count = 0; count < 3; count++) await letThrough();
  expect(await bodies(comments)).toEqual(["First", "A", "B", "C"]);
  expect(await bodies(server)).toEqual(["First", "A", "B", "C"]);
  expect((await server.get(id))!.isResolved).toBe(true);
  expect(comments.waitingCount).toBe(0);
});

test("a reply written while older ones are being sent goes after them, also when the connection drops in between", async () => {
  const { connection, comments, server, id, bodies, letThrough } = await slowServer();
  connection.goOffline();
  for (const body of ["A", "B", "C"]) await comments.reply(id, body);
  connection.goOnline();
  const late = comments.reply(id, "D");
  await letThrough();
  connection.goOffline();
  await late;
  expect(comments.waitingCount).toBe(3);
  expect(await bodies(comments)).toEqual(["First", "A", "B", "C", "D"]);
  connection.goOnline();
  for (let count = 0; count < 3; count++) await letThrough();
  await vi.waitFor(() => expect(comments.waitingCount).toBe(0));
  expect(await bodies(server)).toEqual(["First", "A", "B", "C", "D"]);
});

test("a reply on its way when the connection drops is in view once it lands", async () => {
  const { connection, comments, id, held, bodies, letThrough } = await slowServer();
  const sending = comments.reply(id, "A");
  await vi.waitFor(() => expect(held).toHaveLength(1));
  connection.goOffline();
  await letThrough();
  await sending;
  expect(await bodies(comments)).toEqual(["First", "A"]);
  expect(comments.waitingCount).toBe(0);
});

test("switching quickly between online and offline neither loses nor repeats a reply", async () => {
  const { connection, comments, ben, id, bodies } = await anaAndBen();
  connection.goOffline();
  await comments.reply(id, "Second");
  await comments.reply(id, "Third");
  connection.goOnline();
  connection.goOffline();
  expect(await bodies(comments)).toEqual(["First", "Second", "Third"]);
  const late = comments.reply(id, "Fourth");
  connection.goOnline();
  await late;
  await comments.list(documentId);
  expect(await bodies(ben)).toEqual(["First", "Second", "Third", "Fourth"]);
  expect(comments.waitingCount).toBe(0);
});

test("offline, a new thread and a reply that is too long are refused at once", async () => {
  const { connection, comments, id } = await anaAndBen();
  connection.goOffline();
  await expect(comments.create(documentId, { quote: "x", blockId: "p1" }, "New")).rejects.toMatchObject({ kind: "offline" });
  await expect(comments.reply(id, "x".repeat(commentLimits.maxBodyChars + 1))).rejects.toMatchObject({ kind: "too-large" });
  await expect(comments.resolve("missing", true)).rejects.toMatchObject({ kind: "not-found" });
  expect(comments.waitingCount).toBe(0);
});

test("deleting needs the connection, and a reply that waited for a thread Ben deleted doesn't hold up the ones after it", async () => {
  const { connection, comments, ben, id, bodies } = await anaAndBen();
  const kept = await comments.create(documentId, { quote: "world", blockId: "p1" }, "Kept");
  connection.goOffline();
  await expect(comments.delete(id, true)).rejects.toMatchObject({ kind: "offline" });
  await comments.reply(id, "Too late");
  await comments.reply(kept.id, "In time");
  await ben.delete!(id, true);
  connection.goOnline();
  expect((await comments.list(documentId)).map((thread) => thread.id)).toEqual([kept.id]);
  expect((await ben.get(kept.id))!.comments.map((comment) => comment.body)).toEqual(["Kept", "In time"]);
  expect(comments.waitingCount).toBe(0);

  await comments.delete(id, false);
  expect(await bodies(ben)).toEqual(["First"]);
});
