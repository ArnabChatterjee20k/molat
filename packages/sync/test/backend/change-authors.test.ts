// Whose edits are written under a Yjs client id, from what peers publish.
import type { PresencePeer } from "@molat/backend";
import type { JsonValue } from "@molat/engine";
import { expect, it } from "vitest";
import { ChangeAuthors } from "../../src/backend/change-authors.ts";

const peer = (id: string, clientId: JsonValue, change: Partial<PresencePeer> = {}): PresencePeer => ({
  peerId: `${id}-tab`,
  actor: { kind: "user", id },
  isVerified: true,
  state: { clientId },
  updatedAt: 0,
  ...change,
});

it("knows a verified peer's id, also after they left", () => {
  const authors = new ChangeAuthors();
  authors.note([peer("ana", 7)]);
  authors.note([]);
  expect(authors.actorOf(7)).toEqual({ kind: "user", id: "ana" });
  expect(authors.actorOf(8)).toBeUndefined();
});

it("believes nobody about an id two actors name, from then on", () => {
  const authors = new ChangeAuthors();
  authors.note([peer("ana", 7)]);
  authors.note([peer("ana", 7), peer("bo", 7)]);
  expect(authors.actorOf(7)).toBeUndefined();
  authors.note([peer("bo", 7)]);
  expect(authors.actorOf(7)).toBeUndefined();
});

it("takes an agent's latest run under the same id", () => {
  const authors = new ChangeAuthors();
  const run = (runId: string) => peer("bot", 7, { actor: { kind: "agent", id: "bot", runId } });
  authors.note([run("1")]);
  authors.note([run("2")]);
  expect(authors.actorOf(7)).toEqual({ kind: "agent", id: "bot", runId: "2" });
});

it("leaves out peers the backend didn't verify and ids that aren't Yjs client ids", () => {
  const authors = new ChangeAuthors();
  authors.note([peer("ana", 7, { isVerified: false }), peer("bo", "8"), peer("cy", -1), peer("di", 1.5), peer("ed", null)]);
  for (const id of [7, 8, -1, 1.5]) expect(authors.actorOf(id)).toBeUndefined();
});

it("remembers a bounded number of ids, and those still here first", () => {
  const authors = new ChangeAuthors();
  for (let id = 0; id < 3000; id++) authors.note([peer("ana", 1_000_000), peer("bo", id)]);
  expect(authors.actorOf(1_000_000)?.id).toBe("ana");
  expect(authors.actorOf(0)).toBeUndefined();
  expect(authors.actorOf(2999)?.id).toBe("bo");
});
