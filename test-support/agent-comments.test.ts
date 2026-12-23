import { expect, it } from "vitest";
import { BackendError, backendErrorKinds, commentLimits, type CommentStore } from "@molat/backend";
import { createMemoryBackend } from "@molat/backend/memory";
import * as server from "../apps/server/src/agent-comments.ts";

it("the server's part of the comment store contract is the one in @molat/backend", async () => {
  expect(server.commentLimits).toEqual(commentLimits);
  for (const kind of backendErrorKinds) expect(server.refusalKind(new BackendError(kind, "x"))).toBe(kind);
  expect(server.refusalKind(new Error("x"))).toBeUndefined();
  const comments: CommentStore = createMemoryBackend().backend({ actor: { kind: "agent", id: "bot" }, token: async () => "" } as never).comments!;
  const store: server.AgentCommentStore = comments;
  const { id } = await store.create("d1", { quote: "q", blockId: "a" }, "Hello");
  expect(await comments.get(id)).toMatchObject({ comments: [{ body: "Hello", author: { kind: "agent", id: "bot" } }] });
  await expect(store.create("d1", { quote: "q", blockId: "a" }, "x".repeat(server.commentLimits.maxBodyChars + 1))).rejects.toMatchObject({ kind: "too-large" });
});
