import { expect, test } from "vitest";
import { createMemoryBackend } from "@molat/backend/memory";

const user = (id: string) => ({ kind: "user", id }) as const;
const anchor = { quote: "brave", blockId: "p1" };

test("a subscriber gets the document's whole list after each change anyone makes, until it unsubscribes", async () => {
  const backend = createMemoryBackend();
  const ana = backend.backend({ actor: user("ana") }).comments!;
  const ben = backend.backend({ actor: user("ben") }).comments!;
  const heard: string[] = [];
  const stop = ana.subscribe!("doc-1", (threads) => heard.push(threads.map((thread) => `${thread.comments.length}${thread.isResolved ? " resolved" : ""}`).join(", ")));
  const { id } = await ben.create("doc-1", anchor, "First");
  await ben.create("doc-2", anchor, "Elsewhere");
  await ana.reply(id, "Second");
  await ben.resolve(id, true);
  await expect(ben.reply(id, "")).rejects.toMatchObject({ kind: "invalid" });
  expect(heard).toEqual(["1", "2", "2 resolved"]);
  stop();
  await ben.resolve(id, false);
  expect(heard).toHaveLength(3);
});

test("someone who can't read the document hears nothing", async () => {
  const backend = createMemoryBackend({ accessFor: (actor) => (actor.id === "eve" ? "none" : "edit") });
  const heard: unknown[] = [];
  backend.backend({ actor: user("eve") }).comments!.subscribe!("doc-1", (threads) => heard.push(threads));
  await backend.backend({ actor: user("ben") }).comments!.create("doc-1", anchor, "First");
  expect(heard).toEqual([]);
});

test("a missing thread is missing for whoever is signed in, whatever each document allows", async () => {
  const access = { ana: "edit", eve: "none", ghost: "signed-out" } as const;
  const backend = createMemoryBackend({
    accessFor: (actor, documentId) => (actor.id === "ghost" ? "signed-out" : documentId === "doc-1" ? access[actor.id as keyof typeof access] : "none"),
  });
  for (const id of ["ana", "eve"]) {
    const comments = backend.backend({ actor: user(id) }).comments!;
    expect(await comments.get("gone")).toBeNull();
    await expect(comments.reply("gone", "Hello")).rejects.toMatchObject({ kind: "not-found" });
    await expect(comments.resolve("gone", true)).rejects.toMatchObject({ kind: "not-found" });
  }
  const signedOut = backend.backend({ actor: user("ghost") }).comments!;
  await expect(signedOut.get("gone")).rejects.toMatchObject({ kind: "unauthorized" });
  await expect(signedOut.reply("gone", "Hello")).rejects.toMatchObject({ kind: "unauthorized" });
  await expect(signedOut.resolve("gone", true)).rejects.toMatchObject({ kind: "unauthorized" });
  // A thread that exists is still checked on its own document.
  const { id } = await backend.backend({ actor: user("ana") }).comments!.create("doc-1", anchor, "First");
  await expect(backend.backend({ actor: user("eve") }).comments!.get(id)).rejects.toMatchObject({ kind: "forbidden" });
});

test("a block id over the cap is refused and nothing is stored, and one at the cap is kept whole", async () => {
  const comments = createMemoryBackend().backend({ actor: user("ana") }).comments!;
  await expect(comments.create("doc-1", { quote: "brave", blockId: "b".repeat(129) }, "First")).rejects.toMatchObject({ kind: "too-large" });
  expect(await comments.list("doc-1")).toEqual([]);
  expect((await comments.create("doc-1", { quote: "brave", blockId: "b".repeat(128) }, "First")).anchor.blockId).toHaveLength(128);
});

test("a deleted thread is gone for everyone, and comes back whole in its place in the list", async () => {
  const backend = createMemoryBackend();
  const ana = backend.backend({ actor: user("ana") }).comments!;
  const ben = backend.backend({ actor: user("ben") }).comments!;
  const { id } = await ben.create("doc-1", anchor, "First");
  const later = await ben.create("doc-1", anchor, "Later");
  await ana.reply(id, "Second");
  const before = await ben.list("doc-1");
  const heard: string[][] = [];
  ben.subscribe!("doc-1", (threads) => heard.push(threads.map((thread) => thread.id)));

  await ana.delete!(id, true);
  await ana.delete!(id, true);
  expect(await ben.get(id)).toBeNull();
  await expect(ben.reply(id, "Late")).rejects.toMatchObject({ kind: "not-found" });
  await ben.delete!(id, false);
  expect(await ben.list("doc-1")).toEqual(before);
  expect(heard).toEqual([[later.id], [id, later.id]]);
  await expect(ana.delete!("constructor", true)).rejects.toMatchObject({ kind: "not-found" });
});
