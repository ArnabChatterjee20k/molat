import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import type { Actor } from "@molat/engine";
import { bindYDoc, createPresence, type Presence, type YDocBinding } from "../src/index.ts";

interface Participant {
  ydoc: Y.Doc;
  awareness: Awareness;
  binding: YDocBinding;
  presence: Presence;
}

function room(actors: Actor[]): Participant[] {
  const participants = actors.map((actor, i) => {
    const ydoc = new Y.Doc();
    ydoc.clientID = i + 1;
    const awareness = new Awareness(ydoc);
    const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
    return { ydoc, awareness, binding, presence: createPresence(awareness, { actor, binding }) };
  });
  for (const from of participants) {
    from.ydoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === "net") return;
      for (const to of participants) if (to !== from) Y.applyUpdate(to.ydoc, update, "net");
    });
    from.awareness.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      if (origin === "net") return;
      const update = encodeAwarenessUpdate(from.awareness, [...added, ...updated, ...removed]);
      for (const to of participants) if (to !== from) applyAwarenessUpdate(to.awareness, update, "net");
    });
  }
  // Bring late joiners up to date with each other's presence.
  for (const from of participants) {
    const update = encodeAwarenessUpdate(from.awareness, [from.awareness.clientID]);
    for (const to of participants) if (to !== from) applyAwarenessUpdate(to.awareness, update, "net");
  }
  return participants;
}

const alice: Actor = { kind: "user", id: "alice" };
const agent: Actor = { kind: "agent", id: "writer-bot", model: "some-model", runId: "run-1" };

describe("presence", () => {
  it("shares actor and colour, and flags agents", () => {
    const [a, b] = room([alice, agent]);
    const seenByA = a!.presence.peers();
    expect(seenByA).toHaveLength(1);
    expect(seenByA[0]).toMatchObject({ actor: agent, isAgent: true, selection: null });
    expect(seenByA[0]!.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(b!.presence.peers()[0]).toMatchObject({ actor: alice, isAgent: false });
  });

  it("names the actor present under a client id, and nobody once they left", () => {
    const [a, b] = room([alice, agent]);
    expect(a!.presence.actorOf(b!.ydoc.clientID)).toEqual(agent);
    expect(a!.presence.actorOf(99)).toBeUndefined();
    b!.presence.destroy();
    expect(a!.presence.actorOf(b!.ydoc.clientID)).toBeUndefined();
  });

  it("a remote cursor stays on the same character while others type before it", () => {
    const [a, b] = room([alice, agent]);
    const bindingA = a!.binding;
    bindingA.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "x", type: "paragraph", content: [{ text: "hello world" }] } }]);

    b!.presence.setSelection({ kind: "text", anchor: { blockId: "x", offset: 6 }, head: { blockId: "x", offset: 11 } });
    expect(a!.presence.peers()[0]!.selection).toEqual({ kind: "text", anchor: { blockId: "x", offset: 6 }, head: { blockId: "x", offset: 11 } });

    bindingA.applyOperations([{ type: "insert_inline", blockId: "x", offset: 0, inlines: [{ text: ">> " }] }]);
    expect(a!.presence.peers()[0]!.selection).toEqual({ kind: "text", anchor: { blockId: "x", offset: 9 }, head: { blockId: "x", offset: 14 } });
  });

  it("a remote cursor in text that is split off moves into the new block", () => {
    const [a, b] = room([alice, agent]);
    a!.binding.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "x", type: "paragraph", content: [{ text: "hello world" }] } }]);
    b!.presence.setSelection({ kind: "text", anchor: { blockId: "x", offset: 8 }, head: { blockId: "x", offset: 8 } });
    a!.binding.applyOperations([{ type: "split_block", blockId: "x", offset: 6, newBlockId: "y" }]);
    expect(a!.presence.peers()[0]!.selection).toEqual({ kind: "text", anchor: { blockId: "y", offset: 2 }, head: { blockId: "y", offset: 2 } });
  });

  it("a selection in a deleted block resolves to null; block selections drop deleted ids", () => {
    const [a, b] = room([alice, agent]);
    const bindingA = a!.binding;
    bindingA.applyOperations([
      { type: "insert_block", parentId: null, index: 0, block: { id: "x", type: "paragraph", content: [{ text: "abc" }] } },
      { type: "insert_block", parentId: null, index: 1, block: { id: "y", type: "paragraph", content: [] } },
    ]);
    b!.presence.setSelection({ kind: "text", anchor: { blockId: "x", offset: 1 }, head: { blockId: "x", offset: 2 } });
    bindingA.applyOperations([{ type: "remove_block", blockId: "x" }]);
    expect(a!.presence.peers()[0]!.selection).toBeNull();

    b!.presence.setSelection({ kind: "blocks", blockIds: ["x", "y"] });
    expect(a!.presence.peers()[0]!.selection).toEqual({ kind: "blocks", blockIds: ["y"] });
  });

  it("notifies on change and clears on destroy", () => {
    const [a, b] = room([alice, agent]);
    let changes = 0;
    const stop = a!.presence.onChange(() => changes++);
    b!.presence.setSelection({ kind: "blocks", blockIds: [] });
    expect(changes).toBeGreaterThan(0);
    stop();
    b!.presence.destroy();
    expect(a!.presence.peers()).toEqual([]);
  });
});

describe("presence and hidden blocks", () => {
  it("a selection in a block the editor does not show resolves to null", () => {
    const [a, b] = room([alice, agent]);
    const bindingA = a!.binding;
    bindingA.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "q", type: "quote", children: [{ id: "i", type: "image", attrs: { src: "i.png" } }] } }]);
    // A removes q while an offline copy of B adds a paragraph inside it; then A receives that.
    const stateA = Y.encodeStateVector(a!.ydoc);
    const offline = new Y.Doc();
    Y.applyUpdate(offline, Y.encodeStateAsUpdate(b!.ydoc));
    const bindingOffline = bindYDoc(offline, { onRemoteTransaction: () => {} });
    bindingOffline.applyOperations([{ type: "insert_block", parentId: "q", index: 0, block: { id: "n1", type: "paragraph", content: [{ text: "hi" }] } }]);
    bindingA.applyOperations([{ type: "remove_block", blockId: "q" }]);
    Y.applyUpdate(a!.ydoc, Y.encodeStateAsUpdate(offline, stateA));
    b!.presence.setSelection({ kind: "blocks", blockIds: ["n1"] });
    expect(a!.presence.peers()[0]!.selection).toBeNull();
    bindingOffline.destroy();
  });
});

describe("presence states from peers", () => {
  it("a state without a selection field is a peer with no selection", () => {
    const [a, b] = room([alice, agent]);
    b!.awareness.setLocalStateField("molat", { actor: { id: "e", kind: "user" }, color: "#d9480f" });
    expect(a!.presence.peers()[0]).toMatchObject({ actor: { id: "e" }, selection: null });
  });
});
