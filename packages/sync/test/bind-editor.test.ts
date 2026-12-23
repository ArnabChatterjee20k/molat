import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { contentText, createEditor, findBlock, type Actor, type EditorChange, type Operation } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";

const fromPeer = Symbol("peer");

/** Two Y.Docs that pass every update to each other, as over a connection. */
function connected(): { a: Y.Doc; b: Y.Doc } {
  const a = new Y.Doc();
  const b = new Y.Doc();
  a.clientID = 1;
  b.clientID = 2;
  a.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== fromPeer) Y.applyUpdate(b, update, fromPeer);
  });
  b.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== fromPeer) Y.applyUpdate(a, update, fromPeer);
  });
  return { a, b };
}

describe("text boundaries (#719, #162)", () => {
  const emoji = "\u{1F600}";
  const seed: Operation[] = ["one", `a${emoji}b${emoji}`].map((text, index) => ({ type: "insert_block", parentId: null, index, block: { id: `p${index}`, type: "paragraph", content: [{ text }] } }));
  const pieceArb = fc.array(fc.constantFrom("a", "b", emoji, emoji[0]!, emoji[1]!), { minLength: 1, maxLength: 4 }).map((parts) => parts.join(""));
  const stepArb = fc.record({ who: fc.constantFrom("editor" as const, "editor" as const, "peer" as const, "undo" as const, "redo" as const), kind: fc.nat(4), block: fc.nat(99), at: fc.nat(99), size: fc.nat(3), text: pieceArb });

  it("an editor's document equals the shared one after any edits, a peer's in the middle of an emoji included", () => {
    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 15 }), (steps) => {
        const { a, b } = connected();
        // The peer writes operations as they are, as a client without the engine's checks would.
        const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
        peer.applyOperations(seed);
        const editor = createEditor({ doc: readDoc(b) });
        const binding = bindEditor(b, editor, { onRemoteRefused: (error) => expect.fail(error.message) });
        steps.forEach(({ who, kind, block, at, size, text }, i) => {
          if (who === "undo" || who === "redo") editor.run(who);
          else {
            const target = editor.doc.blocks[block % editor.doc.blocks.length]!;
            const length = contentText(target.content!).length;
            const blockId = target.id;
            const from = at % (length + 1);
            const to = Math.min(length, from + size);
            const ops: Operation[] = [
              kind === 0
                ? { type: "insert_inline", blockId, offset: from, inlines: [{ text }] }
                : kind === 1
                  ? { type: "remove_inline", blockId, offset: from, length: to - from }
                  : kind === 2
                    ? { type: "add_mark", blockId, from, to, mark: { type: "bold" } }
                    : kind === 3
                      ? { type: "remove_mark", blockId, from, to, markType: "bold" }
                      : { type: "split_block", blockId, offset: from, newBlockId: `n${i}` },
            ];
            if (who === "peer") peer.applyOperations(ops);
            else editor.apply({ ops, actor: editor.actor });
          }
          expect(readDoc(b)).toEqual(editor.doc);
          expect(readDoc(a)).toEqual(editor.doc);
        });
        binding.destroy();
        peer.destroy();
      }),
      { numRuns: propertyRuns() },
    );
  });
});

describe("bindEditor", () => {
  it("applies remote edits to content the schema doesn't know, which the same local edits can't make", () => {
    const { a, b } = connected();
    // `a` is a newer client: its schema has a callout_v9 block that the editor's default schema lacks.
    const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "end" }] } }]);
    const editor = createEditor({ doc: readDoc(b) });
    const refused: string[] = [];
    const binding = bindEditor(b, editor, { onRemoteRefused: (error) => refused.push(error.code) });

    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "c", type: "callout_v9", children: [{ id: "cp", type: "paragraph", content: [{ text: "inside" }] }] } }]);
    const intoUnknown: Operation[] = [{ type: "insert_inline", blockId: "cp", offset: 0, inlines: [{ text: "remote " }] }];
    peer.applyOperations(intoUnknown);
    expect(refused).toEqual([]);
    expect(findBlock(editor.doc, "c")?.type).toBe("callout_v9");
    expect(findBlock(editor.doc, "cp")!.content).toEqual([{ text: "remote inside" }]);

    const local = editor.apply({ ops: intoUnknown, actor: editor.actor });
    expect(local.ok ? "ok" : local.error.code).toBe("read_only_content");

    // Local edits still reach the other Y.Doc, and remote ones are not written back as local.
    expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 3, inlines: [{ text: "!" }] }], actor: editor.actor }).ok).toBe(true);
    expect(readDoc(a)).toEqual(editor.doc);
    expect(readDoc(b)).toEqual(editor.doc);

    binding.destroy();
    peer.applyOperations([{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "x" }] }]);
    expect(findBlock(editor.doc, "p")!.content).toEqual([{ text: "end!" }]);
    peer.destroy();
  });

  it("writes changes that listeners make in reply to a remote change", () => {
    const { a, b } = connected();
    const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "ab" }] } }]);
    const editor = createEditor({ doc: readDoc(b) });
    const binding = bindEditor(b, editor);
    let replied = false;
    editor.subscribe(() => {
      if (replied) return;
      replied = true;
      expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: ">" }] }], actor: editor.actor }).ok).toBe(true);
    });
    peer.applyOperations([{ type: "insert_inline", blockId: "p", offset: 2, inlines: [{ text: "c" }] }]);
    expect(findBlock(editor.doc, "p")!.content).toEqual([{ text: ">abc" }]);
    expect(readDoc(a)).toEqual(editor.doc);
    binding.destroy();
    peer.destroy();
  });

  it("writes a listener's reply to a local change after that change, even when the listener was subscribed first", () => {
    const { a, b } = connected();
    const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "ab" }] } }]);
    const editor = createEditor({ doc: readDoc(b) });
    let replied = false;
    editor.subscribe(() => {
      if (replied) return;
      replied = true;
      expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 3, inlines: [{ text: "!" }] }], actor: editor.actor }).ok).toBe(true);
    });
    const binding = bindEditor(b, editor);
    expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 2, inlines: [{ text: "c" }] }], actor: editor.actor }).ok).toBe(true);
    expect(findBlock(editor.doc, "p")!.content).toEqual([{ text: "abc!" }]);
    expect(readDoc(b)).toEqual(editor.doc);
    expect(readDoc(a)).toEqual(editor.doc);
    binding.destroy();
    peer.destroy();
  });

  it("throws a remote transaction the editor refuses when onRemoteRefused is left out", () => {
    const { a, b } = connected();
    const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "ab" }] } }]);
    const editor = createEditor({ doc: { blocks: [{ id: "q", type: "paragraph", content: [] }] } });
    const binding = bindEditor(b, editor);
    expect(() => peer.applyOperations([{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "x" }] }])).toThrow(/refused a remote transaction \(\w+\)/);
    expect(findBlock(editor.doc, "q")).toBeDefined();
    binding.destroy();
    peer.destroy();
  });

  it("writes a listener's reply to a remote change even when it uses the remote change's actor", () => {
    const { a, b } = connected();
    const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "ab" }] } }]);
    const editor = createEditor({ doc: readDoc(b) });
    const binding = bindEditor(b, editor);
    let replied = false;
    editor.subscribe((change) => {
      if (replied) return;
      replied = true;
      expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: ">" }] }], actor: change.actor }).ok).toBe(true);
    });
    peer.applyOperations([{ type: "insert_inline", blockId: "p", offset: 2, inlines: [{ text: "c" }] }]);
    expect(findBlock(editor.doc, "p")!.content).toEqual([{ text: ">abc" }]);
    expect(readDoc(a)).toEqual(editor.doc);
    binding.destroy();
    peer.destroy();
  });

  it("reports a remote transaction the editor refuses instead of dropping it", () => {
    const { a, b } = connected();
    const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "ab" }] } }]);
    // An editor whose Doc is not what the Y.Doc holds: the remote edit points at a block it lacks.
    const editor = createEditor({ doc: { blocks: [{ id: "q", type: "paragraph", content: [] }] } });
    const refused: string[] = [];
    const binding = bindEditor(b, editor, { onRemoteRefused: (error) => refused.push(error.code) });
    peer.applyOperations([{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "x" }] }]);
    expect(refused).toHaveLength(1);
    binding.destroy();
    peer.destroy();
  });
  it("keeps two replicas equal when each removes one of the last two text blocks at the same time", () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    a.clientID = 1;
    b.clientID = 2;
    const seedBlocks = [
      { type: "insert_block", parentId: null, index: 0, block: { id: "p1", type: "paragraph", content: [{ text: "one" }] } },
      { type: "insert_block", parentId: null, index: 1, block: { id: "p2", type: "paragraph", content: [{ text: "two" }] } },
      { type: "insert_block", parentId: null, index: 2, block: { id: "h", type: "horizontal_rule" } },
    ] as const satisfies readonly Operation[];
    const seeder = bindYDoc(a, { onRemoteTransaction: () => {} });
    seeder.applyOperations(seedBlocks);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a), fromPeer);
    seeder.destroy();

    // Updates are held back so both removals happen before either replica hears of the other.
    const toB: Uint8Array[] = [];
    const toA: Uint8Array[] = [];
    a.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== fromPeer) toB.push(update);
    });
    b.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== fromPeer) toA.push(update);
    });
    const editorA = createEditor({ doc: readDoc(a), selection: { kind: "text", anchor: { blockId: "p1", offset: 1 }, head: { blockId: "p1", offset: 1 } } });
    const editorB = createEditor({ doc: readDoc(b), selection: { kind: "text", anchor: { blockId: "p2", offset: 1 }, head: { blockId: "p2", offset: 1 } } });
    const bindingA = bindEditor(a, editorA);
    const bindingB = bindEditor(b, editorB);
    expect(editorA.apply({ ops: [{ type: "remove_block", blockId: "p1" }], actor: editorA.actor }).ok).toBe(true);
    expect(editorB.apply({ ops: [{ type: "remove_block", blockId: "p2" }], actor: editorB.actor }).ok).toBe(true);
    for (const update of toB) Y.applyUpdate(b, update, fromPeer);
    for (const update of toA) Y.applyUpdate(a, update, fromPeer);

    for (const [editor, ydoc] of [[editorA, a], [editorB, b]] as const) {
      expect(editor.doc.blocks.map((block) => block.id)).toEqual(["h"]);
      expect(editor.doc).toEqual(readDoc(ydoc));
    }
    expect(readDoc(a)).toEqual(readDoc(b));
    bindingA.destroy();
    bindingB.destroy();
  });
});

describe("who made a remote change", () => {
  const agent: Actor = { kind: "agent", id: "writer-bot", model: "some-model", runId: "run-1" };
  const ana: Actor = { kind: "user", id: "ana" };
  const unknown: Actor = { kind: "system", id: "sync" };
  const insert = (text: string): Operation[] => [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text }] }];

  function watched(actors: ReadonlyMap<number, Actor>, editorActor: Actor = { kind: "user", id: "me" }) {
    const { a, b } = connected();
    const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "ab" }] } }]);
    const editor = createEditor({ doc: readDoc(b), actor: editorActor });
    const binding = bindEditor(b, editor, { actorOf: (clientId) => actors.get(clientId) });
    const changes: EditorChange[] = [];
    editor.subscribe((change) => changes.push(change));
    return { a, b, peer, editor, binding, changes };
  }

  it("a remote transaction from an agent's replica arrives with that agent's actor, and stays out of undo", () => {
    const { peer, editor, changes } = watched(new Map([[1, agent]]));
    peer.applyOperations(insert("hi "));
    expect(changes.map((change) => [change.actor, change.isRemote])).toEqual([[agent, true]]);
    expect(editor.can("undo")).toBe(false);
  });

  it("the same person's other tab is remote too, and its edits can't be undone here", () => {
    const me: Actor = { kind: "user", id: "me" };
    const { peer, editor, changes } = watched(new Map([[1, me]]), me);
    peer.applyOperations(insert("hi "));
    expect(changes.map((change) => [change.actor, change.isRemote])).toEqual([[me, true]]);
    expect(editor.can("undo")).toBe(false);
  });

  it("falls back to remoteActor for an unknown id, for several actors at once and for a change that only deletes", () => {
    const actors = new Map([[1, agent]]);
    const { b, peer, changes } = watched(actors);
    peer.applyOperations([{ type: "remove_inline", blockId: "p", offset: 0, length: 1 }]);
    expect(changes.at(-1)!.actor).toEqual(unknown);

    // Two people's edits in one update, as after being offline.
    const c = new Y.Doc();
    c.clientID = 3;
    Y.applyUpdate(c, Y.encodeStateAsUpdate(b));
    const third = bindYDoc(c, { onRemoteTransaction: () => {} });
    third.applyOperations(insert("c"));
    const d = new Y.Doc();
    d.clientID = 4;
    Y.applyUpdate(d, Y.encodeStateAsUpdate(c));
    bindYDoc(d, { onRemoteTransaction: () => {} }).applyOperations(insert("d"));
    actors.set(3, agent).set(4, ana);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(d), fromPeer);
    expect(changes.at(-1)!.actor).toEqual(unknown);

    actors.delete(1);
    peer.applyOperations(insert("x"));
    expect(changes.at(-1)!.actor).toEqual(unknown);
  });

  it("one update with one person's text and another's deletion has the actor of the text: nothing in it says who deleted", () => {
    const { a, b, peer, changes } = watched(new Map([[1, agent], [3, ana]]));
    const c = new Y.Doc();
    c.clientID = 3;
    Y.applyUpdate(c, Y.encodeStateAsUpdate(b));
    bindYDoc(c, { onRemoteTransaction: () => {} }).applyOperations(insert("c"));
    const missed: Uint8Array[] = [];
    const other = new Y.Doc();
    other.clientID = 1;
    Y.applyUpdate(other, Y.encodeStateAsUpdate(a));
    other.on("update", (update: Uint8Array) => missed.push(update));
    bindYDoc(other, { onRemoteTransaction: () => {} }).applyOperations([{ type: "remove_inline", blockId: "p", offset: 1, length: 1 }]);
    peer.destroy();
    Y.applyUpdate(b, Y.mergeUpdates([Y.encodeStateAsUpdate(c), ...missed]), fromPeer);
    expect(changes.at(-1)!.transaction.ops.map((op) => op.type).sort()).toEqual(["insert_inline", "remove_inline"]);
    expect(changes.at(-1)!.actor).toEqual(ana);
  });

  it("one update with edits of one actor under two ids has that actor", () => {
    const { b, changes } = watched(new Map([[3, ana], [4, ana]]));
    const c = new Y.Doc();
    c.clientID = 3;
    Y.applyUpdate(c, Y.encodeStateAsUpdate(b));
    bindYDoc(c, { onRemoteTransaction: () => {} }).applyOperations(insert("c"));
    const d = new Y.Doc();
    d.clientID = 4;
    Y.applyUpdate(d, Y.encodeStateAsUpdate(c));
    bindYDoc(d, { onRemoteTransaction: () => {} }).applyOperations(insert("d"));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(d), fromPeer);
    expect(changes.at(-1)!.actor).toEqual(ana);
  });

  it("stops listening when the binding is destroyed", () => {
    const { a, peer, binding, changes } = watched(new Map([[1, agent]]));
    binding.destroy();
    peer.applyOperations(insert("x"));
    expect(changes).toEqual([]);
    expect(readDoc(a).blocks).toHaveLength(1);
  });
});
