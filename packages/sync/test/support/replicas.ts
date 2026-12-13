// Replicas of one document, each an editor Doc bound to its own Y.Doc, synced in memory.
import * as Y from "yjs";
import type { Doc, Operation, SchemaSpec, Transaction } from "@molat/engine";
import { bindYDoc, isSafePeerUpdate, readDoc, type YDocBinding } from "../../src/index.ts";
import { applyOperations, canonicalDoc } from "./reference-applier.ts";
import { testSchema } from "./schema.ts";

const fromNetwork = Symbol("network");

export interface Replica {
  readonly name: string;
  readonly schema: SchemaSpec;
  readonly ydoc: Y.Doc;
  readonly binding: YDocBinding;
  /** The editor's Doc: local ops applied directly, remote ones through the binding's transactions. */
  doc: Doc;
  readonly received: Transaction[];
  edit(ops: readonly Operation[]): void;
}

interface Message {
  readonly from: Replica;
  readonly to: Replica;
  readonly update: Uint8Array;
}

export class Network {
  readonly replicas: Replica[] = [];
  readonly inFlight: Message[] = [];

  /**
   * `textCapacity` for every binding; small values put blocks in many shared texts. With
   * `checksUpdates`, every update a replica sends must pass `isSafePeerUpdate` against the
   * sender's document (a relay that has everything the sender has), or sending throws.
   */
  private readonly textCapacity: number | undefined;
  private readonly checksUpdates: boolean;

  /** The schema every replica reads and validates with. */
  private readonly schema: SchemaSpec;

  constructor(textCapacity?: number, checksUpdates = false, schema: SchemaSpec = testSchema) {
    this.textCapacity = textCapacity;
    this.checksUpdates = checksUpdates;
    this.schema = schema;
  }

  add(name: string, clientId: number): Replica {
    const ydoc = new Y.Doc();
    ydoc.clientID = clientId;
    // A replica joining late starts from everyone's current state.
    for (const other of this.replicas) Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other.ydoc), fromNetwork);
    const received: Transaction[] = [];
    const replica: Replica = {
      name,
      schema: this.schema,
      ydoc,
      doc: readDoc(ydoc, this.schema),
      received,
      binding: undefined as unknown as YDocBinding,
      edit(ops) {
        replica.doc = applyOperations(replica.doc, ops, this.schema);
        replica.binding.applyOperations(ops);
      },
    };
    (replica as { binding: YDocBinding }).binding = bindYDoc(ydoc, {
      schema: this.schema,
      ...(this.textCapacity === undefined ? {} : { textCapacity: this.textCapacity }),
      onRemoteTransaction: (transaction) => {
        received.push(transaction);
        replica.doc = applyOperations(replica.doc, transaction.ops, this.schema);
      },
    });
    ydoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === fromNetwork) return;
      if (this.checksUpdates && !isSafePeerUpdate(update, { doc: ydoc })) throw new Error(`${name} sent an update isSafePeerUpdate refuses`);
      for (const other of this.replicas) if (other !== replica) this.inFlight.push({ from: replica, to: other, update });
    });
    this.replicas.push(replica);
    return replica;
  }

  /**
   * Delivers one in-flight update, chosen by `pick`. With `inOrder`, only the oldest update from
   * each sender to each receiver can go, as over one connection; otherwise any can, as Yjs allows.
   */
  deliver(pick: number, inOrder = false): void {
    if (this.inFlight.length === 0) return;
    const candidates = inOrder
      ? this.inFlight.filter((message, i) => this.inFlight.findIndex((other) => other.from === message.from && other.to === message.to) === i)
      : this.inFlight;
    const message = candidates[pick % candidates.length]!;
    this.inFlight.splice(this.inFlight.indexOf(message), 1);
    Y.applyUpdate(message.to.ydoc, message.update, fromNetwork);
  }

  /** Delivers everything, in the order `picks` chooses, until nothing is in flight. */
  settle(picks: readonly number[] = [], inOrder = false): void {
    let i = 0;
    while (this.inFlight.length > 0) this.deliver(picks[i++ % Math.max(picks.length, 1)] ?? 0, inOrder);
  }
}

/** The document as each replica's Y.Doc holds it, in canonical form. */
export function storedDoc(replica: Replica): Doc {
  return canonicalDoc(readDoc(replica.ydoc, replica.schema));
}

export function editorDoc(replica: Replica): Doc {
  return canonicalDoc(replica.doc);
}

/** Whether the replica holds a peer's updates that Yjs can't apply yet (they arrived before what they build on). */
export function isHoldingPeerUpdates(replica: Replica): boolean {
  return replica.ydoc.store.pendingStructs !== null || replica.ydoc.store.pendingDs !== null;
}
