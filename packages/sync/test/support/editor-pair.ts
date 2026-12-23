// Two real editors bound to their own Y.Docs, with the updates between them delivered when a test says so.
import { expect } from "vitest";
import * as Y from "yjs";
import { createEditor, type Block, type Editor, type Operation, type SchemaSpec } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../../src/index.ts";

const fromPeer = Symbol("peer");

export interface Side {
  readonly name: string;
  readonly ydoc: Y.Doc;
  readonly editor: Editor;
}

/** Two editors on one document, with the updates each still has to get from the other. */
export class Pair {
  readonly sides: readonly [Side, Side];
  private readonly schema: SchemaSpec | undefined;
  private readonly inFlight: { to: Y.Doc; update: Uint8Array }[] = [];

  constructor(blocks: readonly Block[], schema?: SchemaSpec) {
    this.schema = schema;
    const withSchema = schema === undefined ? {} : { schema };
    const ydocs = [new Y.Doc(), new Y.Doc()] as const;
    ydocs.forEach((ydoc, i) => (ydoc.clientID = i + 1));
    const seeding = bindYDoc(ydocs[0], { ...withSchema, onRemoteTransaction: () => {} });
    seeding.applyOperations(blocks.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block })));
    seeding.destroy();
    Y.applyUpdate(ydocs[1], Y.encodeStateAsUpdate(ydocs[0]), fromPeer);
    const side = (i: 0 | 1): Side => {
      const ydoc = ydocs[i];
      const editor = createEditor({ doc: readDoc(ydoc, schema), actor: { kind: "user", id: `u${i}` } });
      bindEditor(ydoc, editor, { ...withSchema, canWrite: true });
      ydoc.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin !== fromPeer) this.inFlight.push({ to: ydocs[i === 0 ? 1 : 0], update });
      });
      return { name: `u${i}`, ydoc, editor };
    };
    this.sides = [side(0), side(1)];
  }

  /** Delivers one update: any of those in flight, so they can arrive out of order. */
  deliver(pick: number): void {
    const [message] = this.inFlight.splice(pick % Math.max(1, this.inFlight.length), 1);
    if (message !== undefined) Y.applyUpdate(message.to, message.update, fromPeer);
  }

  /** Whether any update is still in flight. */
  get isBusy(): boolean {
    return this.inFlight.length > 0;
  }

  settle(): void {
    while (this.inFlight.length > 0) this.deliver(0);
  }

  /** While Yjs holds updates back an editor keeps values its Y.Doc has lost for the moment (see LAYOUT.md). */
  expectEditorsMatch(): void {
    for (const { name, ydoc, editor } of this.sides) {
      if (ydoc.store.pendingStructs !== null || ydoc.store.pendingDs !== null) continue;
      expect(editor.doc, `${name}'s editor`).toEqual(readDoc(ydoc, this.schema));
    }
  }
}
