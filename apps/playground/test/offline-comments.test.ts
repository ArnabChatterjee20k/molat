import { commentLimits, type CommentStore } from "@molat/backend";
import { createMemoryBackend } from "@molat/backend-conformance/memory";
import { expect, test } from "vitest";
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
  expect(pushed).toEqual([4]);
});

test("a connection that drops and returns while sending neither loses nor repeats a reply", async () => {
  const { connection, comments, ben, id, bodies } = await anaAndBen();
  connection.goOffline();
  await comments.reply(id, "Second");
  await comments.reply(id, "Third");
  connection.goOnline();
  connection.goOffline();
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
