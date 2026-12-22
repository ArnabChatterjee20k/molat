// What a room confirms must be in what a new server would load, after any messages in any order: whole, split, late,
// repeated, and with bytes changed.
import fc from "fast-check";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { loadDocument, type LoadedDocument } from "../src/load-document.ts";
import { createMetrics } from "../src/metrics.ts";
import { messageType, Room, RoomFailedError, type Peer } from "../src/room.ts";
import type { DocumentStore } from "../src/document-store.ts";
import { createContractStore, createMemoryStore } from "./collab-client.ts";

const options = { flushIntervalMs: 60_000, encodeIntervalMs: 0, maxDocumentBytes: 1024 * 1024 };

/** One connection: remembers what it sent, and which of it the server has confirmed. */
class Sender implements Peer {
  readonly authorization = { actor: "someone", access: "edit" } as const;
  readonly wantsSavedCount = true;
  readonly sent: Uint8Array[] = [];
  confirmed = 0;
  closedWith: number | null = null;
  send(message: Uint8Array): void {
    const decoder = decoding.createDecoder(message);
    if (decoding.readVarUint(decoder) === messageType.saved) this.confirmed = decoding.readVarUint(decoder);
  }
  close(code: number): void {
    this.closedWith = code;
  }
}

function updateMessage(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.sync);
  syncProtocol.writeUpdate(encoder, update);
  return encoding.toUint8Array(encoder);
}

type Ranges = Map<number, [from: number, to: number][]>;

function add(ranges: Ranges, client: number, from: number, to: number): void {
  const list = ranges.get(client) ?? [];
  list.push([from, to]);
  ranges.set(client, list);
}

const isCovered = (ranges: Ranges, client: number, from: number, to: number): boolean => {
  let at = from;
  for (const [start, end] of (ranges.get(client) ?? []).sort((a, b) => a[0] - b[0])) if (start <= at && end > at) at = end;
  return at >= to;
};

/** What of `update` is missing from a loaded document, as text; undefined when it is all there, or waiting there. */
function missingFrom({ doc, held, setAside }: LoadedDocument, update: Uint8Array): string | undefined {
  // The one exception: while it waited, another update used its ids for something else. Its row stays in the store.
  const waited = [...held.rows(), ...setAside.filter(({ wasWaiting }) => wasWaiting).map(({ row }) => row)];
  const structs: Ranges = new Map();
  const deletions: Ranges = new Map();
  for (const [client, items] of doc.store.clients) {
    add(structs, client, 0, Y.getState(doc.store, client));
    for (const item of items) if (item.deleted) add(deletions, client, item.id.clock, item.id.clock + item.length);
  }
  for (const row of waited) {
    const decoded = Y.decodeUpdate(row);
    for (const struct of decoded.structs) if (!(struct instanceof Y.Skip)) add(structs, struct.id.client, struct.id.clock, struct.id.clock + struct.length);
    for (const [client, ranges] of decoded.ds.clients) for (const { clock, len } of ranges) add(deletions, client, clock, clock + len);
  }
  const { structs: wanted, ds } = Y.decodeUpdate(update);
  for (const struct of wanted) {
    if (struct instanceof Y.Skip) continue;
    const { client, clock } = struct.id;
    if (!isCovered(structs, client, clock, clock + struct.length)) return `struct ${client}:${clock}+${struct.length}`;
    if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentString)) continue;
    for (let offset = 0; offset < struct.length; offset++) {
      if (clock + offset >= Y.getState(doc.store, client)) break;
      const items = doc.store.clients.get(client)!;
      const stored = items[Y.findIndexSS(items, clock + offset)]!;
      if (stored.deleted) continue;
      const content = (stored as Y.Item).content;
      const is = content instanceof Y.ContentString ? content.str[clock + offset - stored.id.clock] : content.constructor.name;
      const wasWaiting = waited.some((row) => Y.decodeUpdate(row).structs.some(({ id, length }) => id.client === client && id.clock <= clock + offset && clock + offset < id.clock + length));
      if (is !== struct.content.str[offset] && !wasWaiting) return `text ${client}:${clock + offset} is ${is}, not ${struct.content.str[offset]}`;
    }
  }
  for (const [client, ranges] of ds.clients) {
    for (const { clock, len } of ranges) if (!isCovered(deletions, client, clock, clock + len)) return `deletion ${client}:${clock}+${len}`;
  }
  return undefined;
}

const step = fc.oneof(
  { weight: 5, arbitrary: fc.record({ do: fc.constant("edit" as const), who: fc.nat(2), what: fc.nat(6), at: fc.nat(), text: fc.string({ minLength: 1, maxLength: 4 }) }) },
  {
    weight: 6,
    arbitrary: fc.record({
      do: fc.constant("send" as const),
      pick: fc.nat(),
      keep: fc.boolean(),
      whole: fc.nat(9),
      changes: fc.oneof({ weight: 2, arbitrary: fc.constant([]) }, fc.array(fc.record({ at: fc.nat(), byte: fc.oneof(fc.nat(11), fc.nat(255)) }), { minLength: 1, maxLength: 3 })),
    }),
  },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("agent" as const), at: fc.nat(), text: fc.string({ minLength: 1, maxLength: 3 }) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("store crash" as const), after: fc.nat(6) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constantFrom("crash" as const, "close" as const, "snapshot" as const) }) },
);

type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

async function run(steps: readonly Step[], isChanged: boolean, compactAfterUpdates: number, store: DocumentStore): Promise<void> {
  const contractStore = "crashAfter" in store ? (store as ReturnType<typeof createContractStore>) : undefined;
  const metrics = createMetrics();
  const load = () => Room.load("d", store, { ...options, compactAfterUpdates }, metrics);
  const outbox: Uint8Array[] = [];
  const clients = [1, 2, 3].map((id) => {
    const doc = new Y.Doc();
    doc.clientID = id;
    doc.on("update", (update: Uint8Array, origin: unknown) => origin !== "server" && outbox.push(update));
    return doc;
  });
  const senders: Sender[] = [];
  const agentTexts: { client: number; clock: number }[] = [];
  let room = await load();
  let sender = new Sender();
  senders.push(sender);
  room.join(sender);
  const restart = async () => {
    room = await load();
  };
  for (const one of steps) {
    if (one.do === "edit") {
      const doc = clients[one.who]!;
      const body = doc.getText("body");
      const at = one.at % (body.length + 1);
      if (one.what <= 2) body.insert(at, one.text);
      else if (one.what === 3) body.delete(at, Math.min(one.text.length, body.length - at));
      else if (one.what === 4) body.format(at, Math.min(one.text.length, body.length - at), { bold: { by: [at] } });
      else if (one.what === 5) doc.getMap("map").set("key", new Y.Text(one.text));
      else {
        const known = Y.encodeStateVector(doc);
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(room.doc, known), "server");
      }
    } else if (one.do === "send" && outbox.length > 0) {
      const index = one.pick % outbox.length;
      let update = outbox[index]!;
      if (!one.keep) outbox.splice(index, 1);
      if (one.whole === 0) update = Y.encodeStateAsUpdate(clients[one.pick % 3]!);
      if (isChanged && one.changes.length > 0) {
        update = update.slice();
        for (const { at, byte } of one.changes) update[at % update.length] = byte;
      }
      if (sender.closedWith !== null) {
        sender = new Sender();
        senders.push(sender);
        room.join(sender);
      }
      room.receive(sender, updateMessage(update));
      if (sender.closedWith === null) sender.sent.push(update);
      if (!isChanged) expect(sender.closedWith).toBeNull();
    } else if (one.do === "agent") {
      try {
        const body = room.doc.getText("body");
        const { isSaved } = await room.edit("agent", 0, () => body.insert(one.at % (body.length + 1), one.text));
        const client = room.doc.clientID;
        if (isSaved) agentTexts.push({ client, clock: Y.getState(room.doc.store, client) });
      } catch (error) {
        if (!(error instanceof RoomFailedError)) throw error;
      }
    } else if (one.do === "store crash") {
      contractStore?.crashAfter(one.after);
    } else if (one.do === "crash") {
      sender.closedWith ??= 1006;
      await restart();
    } else if (one.do === "close" || one.do === "snapshot") {
      sender.closedWith ??= 1006;
      await room.close();
      await restart();
    }
    if (contractStore?.hasCrashed) {
      // The server went down with it: what the room still had is gone.
      sender.closedWith ??= 1006;
      contractStore.recover();
      await restart();
    }
    if (room.isFailed) {
      expect(isChanged).toBe(true);
      await room.close();
      await restart();
    }
    try {
      await room.flush();
    } catch (error) {
      if (!contractStore?.hasCrashed) throw error;
    }
    if (contractStore?.hasCrashed) {
      sender.closedWith ??= 1006;
      contractStore.recover();
      await restart();
    }
    // What a server that starts now would have.
    const loaded = loadDocument(await store.load("d"));
    for (const { sent, confirmed } of senders) for (const update of sent.slice(0, confirmed)) expect(missingFrom(loaded, update)).toBeUndefined();
    for (const { client, clock } of agentTexts) expect(Y.getState(loaded.doc.store, client)).toBeGreaterThanOrEqual(clock);
    if (!isChanged) expect(loaded.setAside).toEqual([]);
    // A waiting deletion may be applied in part when it is read again, so both get the stored rows once more.
    const { snapshot, updates: rows } = await store.load("d");
    const updates = snapshot === null ? rows : [...rows, snapshot];
    const [stored, open] = (loaded.held.size === 0 ? [loaded.doc, room.doc] : [loaded.doc, room.doc].map((doc) => loadDocument({ snapshot: Y.encodeStateAsUpdate(doc), updates }).doc)).map((doc) => doc.getText("body"));
    // With neighbours changed to ones no editor writes, Yjs itself may order the same text in two ways.
    if (isChanged) expect([...stored!.toString()].sort()).toEqual([...open!.toString()].sort());
    else expect(stored!.toDelta()).toEqual(open!.toDelta());
  }
}

/** The cases of each property are shared out, so each part has its own time limit. */
const parts: [what: string, compactAfterUpdates: number, createStore: () => DocumentStore][] = [
  ["a store that leaves rows alone, no snapshots", 1000, () => createMemoryStore({ leavesRows: true })],
  ["a store that leaves rows alone, a snapshot after 3 updates", 3, () => createMemoryStore({ leavesRows: true })],
  ["a store with only the required methods, a snapshot after 3 updates", 3, createContractStore],
  ["a store with only the required methods, a snapshot after every update", 1, createContractStore],
];

describe.each(parts)("everything confirmed is in what a new server loads (%s)", (_, compactAfterUpdates, createStore) => {
  it.each([
    ["late, repeated, split and out of order", false],
    ["with bytes changed", true],
  ])("when messages arrive %s", async (_, isChanged) => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 5, maxLength: 30 }), (steps) => run(steps, isChanged, compactAfterUpdates, createStore())),
      { numRuns: Math.ceil(propertyRuns() / parts.length) },
    );
  });
});
