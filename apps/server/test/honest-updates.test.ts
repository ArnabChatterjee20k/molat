// An editor that only ever sends what it wrote is never refused, whatever it sends again, and however far the room is
// behind it or ahead of it.
import fc from "fast-check";
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { createMetrics } from "../src/metrics.ts";
import { messageType, Room, type Peer } from "../src/room.ts";
import { createMemoryStore } from "./collab-client.ts";

const options = { flushIntervalMs: 60_000, compactAfterUpdates: 5, encodeIntervalMs: 0, maxDocumentBytes: 1024 * 1024 };

function updateMessage(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.sync);
  syncProtocol.writeUpdate(encoder, update);
  return encoding.toUint8Array(encoder);
}

/** An editor with undo, and its unsent updates. Yjs merges and removes structs in it as it does in a browser. */
class Editor implements Peer {
  readonly authorization = { actor: "someone", access: "edit" } as const;
  readonly doc = new Y.Doc();
  readonly undo = new Y.UndoManager([this.doc.getText("body"), this.doc.getMap("blocks"), this.doc.getArray("list")], { captureTimeout: 0 });
  /** Not delivered yet, oldest first. */
  queue: Uint8Array[] = [];
  /** Everything it ever made, and what it knew the room to have at some points. */
  readonly made: Uint8Array[] = [];
  readonly known: Uint8Array[] = [new Uint8Array([0])];
  closedWith: string | null = null;

  constructor(id: number) {
    this.doc.clientID = id;
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === "room") return;
      this.queue.push(update);
      this.made.push(update);
    });
  }
  send(): void {}
  close(code: number, reason: string): void {
    this.closedWith = `${code} ${reason}`;
  }
}

const texts = ["a", "bc", "def", "😀", "x😀y"];
const edits = ["type", "type", "type", "delete", "delete", "format", "embed", "add block", "type in block", "delete in block", "remove block", "add values", "remove values", "undo", "undo", "redo"] as const;
const step = fc.oneof(
  { weight: 8, arbitrary: fc.record({ do: fc.constant("edit" as const), who: fc.nat(2), what: fc.constantFrom(...edits), at: fc.nat(1000), size: fc.integer({ min: 1, max: 5 }) }) },
  { weight: 4, arbitrary: fc.record({ do: fc.constant("send" as const), who: fc.nat(2), what: fc.constantFrom("next", "next", "all", "merged", "again", "whole", "missing", "old diff"), at: fc.nat(1000) }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant("pull" as const), who: fc.nat(2) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("lose queue" as const), who: fc.nat(2) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("agent" as const), at: fc.nat(1000) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constantFrom("crash" as const, "reopen" as const) }) },
);
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

function edit(doc: Y.Doc, what: string, at: number, size: number): void {
  const body = doc.getText("body");
  const blocks = doc.getMap<Y.Text>("blocks");
  const list = doc.getArray<unknown>("list");
  const place = at % (body.length + 1);
  const key = `block ${at % 3}`;
  const block = blocks.get(key);
  if (what === "type") body.insert(place, texts[size - 1]!);
  else if (what === "delete") body.delete(place, Math.min(size, body.length - place));
  else if (what === "format") body.format(place, Math.min(size, body.length - place), { mark: at % 2 === 0 ? { by: [size], note: undefined } : null });
  else if (what === "embed") body.insertEmbed(place, { kind: "image", size, alt: undefined });
  else if (what === "add block") blocks.set(key, new Y.Text(texts[size - 1]));
  else if (what === "type in block") block?.insert(block.length, texts[size - 1]!);
  else if (what === "delete in block") block?.delete(0, Math.min(size, block.length));
  else if (what === "remove block") blocks.delete(key);
  else if (what === "add values") list.insert(at % (list.length + 1), [size, { value: size, nothing: undefined }, NaN, null]);
  else if (what === "remove values") list.delete(at % (list.length + 1), Math.min(size, list.length - (at % (list.length + 1))));
}

/** What a document holds once it is written and read, which drops what can't be: the room's own edits still have it. */
function contentOf(edited: Y.Doc) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(edited));
  const content = { body: doc.getText("body").toDelta(), blocks: doc.getMap("blocks").toJSON(), list: doc.getArray("list").toJSON() };
  // Yjs replaces the halves of a pair that an edit splits, on each side at its own time.
  return JSON.parse(JSON.stringify(content, (_, value: unknown) => (typeof value === "string" ? value.replace(/[\ud800-\udfff\ufffd]/g, "?") : value)));
}

async function run(steps: readonly Step[]): Promise<void> {
  const store = createMemoryStore();
  const metrics = createMetrics();
  const editors = [1, 2, 3].map((id) => new Editor(id));
  const open = async (): Promise<Room> => {
    const opened = await Room.load("d", store, options, metrics);
    for (const editor of editors) opened.join(editor);
    return opened;
  };
  let room = await open();
  const send = (editor: Editor, update: Uint8Array): void => {
    room.receive(editor, updateMessage(update));
    expect(editor.closedWith).toBeNull();
    expect(room.isFailed).toBe(false);
  };
  const pull = (editor: Editor): void => {
    editor.known.push(Y.encodeStateVector(room.doc));
    Y.applyUpdate(editor.doc, Y.encodeStateAsUpdate(room.doc), "room");
  };
  for (const one of steps) {
    if (one.do === "edit") {
      const editor = editors[one.who]!;
      if (one.what === "undo") editor.undo.undo();
      else if (one.what === "redo") editor.undo.redo();
      else edit(editor.doc, one.what, one.at, one.size);
    } else if (one.do === "send") {
      const editor = editors[one.who]!;
      const { doc, queue, made, known } = editor;
      if (one.what === "next" && queue.length > 0) send(editor, queue.shift()!);
      else if (one.what === "all") for (const update of queue.splice(0)) send(editor, update);
      else if (one.what === "merged" && queue.length > 0) send(editor, Y.mergeUpdates(queue.splice(0)));
      else if (one.what === "again" && made.length > 0) send(editor, Y.mergeUpdates(made.slice(one.at % made.length)));
      else if (one.what === "whole") send(editor, Y.encodeStateAsUpdate(doc));
      else if (one.what === "missing") send(editor, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(room.doc)));
      else if (one.what === "old diff") send(editor, Y.encodeStateAsUpdate(doc, known[one.at % known.length]!));
    } else if (one.do === "pull") pull(editors[one.who]!);
    else if (one.do === "lose queue") editors[one.who]!.queue = [];
    else if (one.do === "agent") await room.edit("agent", 0, (doc) => edit(doc, edits[one.at % 13]!, one.at, 1 + (one.at % 5)));
    else if (one.do === "crash") room = await open();
    else {
      await room.close();
      room = await open();
    }
  }
  for (const editor of editors) send(editor, Y.encodeStateAsUpdate(editor.doc));
  for (const editor of editors) {
    pull(editor);
    expect(contentOf(editor.doc)).toEqual(contentOf(room.doc));
  }
  await room.close();
  expect(metrics.storedUpdatesSetAside).toBe(0);
}

describe("an update from an editor that sends only what it wrote", () => {
  it.each([1, 2, 3])("is never refused, and everyone ends with the same document (part %i of 3)", async () => {
    await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 10, maxLength: 40 }), run), { numRuns: Math.ceil(propertyRuns() / 3) });
  });
});
