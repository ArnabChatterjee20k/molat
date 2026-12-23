import { expect, test } from "vitest";
import { createMemoryBackend } from "../src/memory-backend.ts";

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
