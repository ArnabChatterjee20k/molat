// People editing one document of paragraphs, each with an editor on their own copy, with undo.
import { expect } from "vitest";
import * as Y from "yjs";
import { createEditor, type Block, type Doc, type Editor, type Operation } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../../src/index.ts";

export const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: text === "" ? [] : [{ text }] });
export const textOf = (block: Block): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("");
/** The blocks as `id:text`, in order. */
export const shown = (blocks: readonly Block[]): string[] => blocks.map((block) => `${block.id}:${textOf(block)}`);

export interface Person {
  readonly ydoc: Y.Doc;
  readonly editor: Editor;
  /** Updates of each other person that haven't arrived yet, oldest first. */
  readonly inbox: Map<number, Uint8Array[]>;
}

export class Session {
  readonly people: readonly Person[];
  readonly #options: { readonly showsHeldText?: boolean };

  constructor(count: number, blocks: readonly Block[], options: { readonly showsHeldText?: boolean; readonly textCapacity?: number } = {}) {
    this.#options = options;
    const first = new Y.Doc();
    first.clientID = 100;
    bindYDoc(first, { ...options, onRemoteTransaction: () => {} }).applyOperations(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
    this.people = Array.from({ length: count }, (_, n) => {
      const ydoc = new Y.Doc();
      ydoc.clientID = n + 1;
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(first));
      const editor = createEditor({ doc: this.read(ydoc), actor: { kind: "user", id: `person ${n}` } });
      bindEditor(ydoc, editor, options);
      return { ydoc, editor, inbox: new Map() };
    });
    this.people.forEach(({ ydoc }, from) =>
      ydoc.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin === "peer") return;
        this.people.forEach(({ inbox }, to) => to !== from && inbox.set(from, [...(inbox.get(from) ?? []), update]));
      }),
    );
  }

  /** What everyone's copy of a document shows. */
  read(ydoc: Y.Doc): Doc {
    return readDoc(ydoc, undefined, this.#options);
  }

  blocks(person: number): readonly Block[] {
    return this.people[person]!.editor.doc.blocks;
  }

  edit(person: number, op: Operation): boolean {
    const { editor } = this.people[person]!;
    return editor.apply({ ops: [op], actor: editor.actor }).ok;
  }

  join(person: number, blockId: string): boolean {
    const blocks = this.blocks(person);
    return this.edit(person, { type: "merge_block", blockId, intoBlockId: blocks[blocks.findIndex(({ id }) => id === blockId) - 1]!.id });
  }

  remove(person: number, blockId: string): boolean {
    return this.edit(person, { type: "remove_block", blockId });
  }

  insertAfter(person: number, blockId: string, block: Block): boolean {
    return this.edit(person, { type: "insert_block", parentId: null, index: this.blocks(person).findIndex(({ id }) => id === blockId) + 1, block });
  }

  /** Delivers one update to a person: the oldest of one sender's. */
  deliver(person: number, pick = 0): void {
    const waiting = [...this.people[person]!.inbox.values()].filter((updates) => updates.length > 0);
    if (waiting.length > 0) Y.applyUpdate(this.people[person]!.ydoc, waiting[pick % waiting.length]!.shift()!, "peer");
  }

  /** Delivers any one update that waits, before those it may depend on. Now and then one again that has arrived. */
  deliverOutOfOrder(person: number, pick: number): void {
    const { ydoc, inbox } = this.people[person]!;
    const waiting = [...inbox.values()].filter((updates) => updates.length > 0);
    const from = waiting[pick % waiting.length];
    if (from === undefined) return;
    const at = (pick >> 2) % from.length;
    Y.applyUpdate(ydoc, from[at]!, "peer");
    if (pick % 5 > 0) from.splice(at, 1);
  }

  /** Delivers everything; every editor, every `readDoc` and a new editor must then show the same. */
  sync(pick: () => number = () => 0): void {
    const waiting = () => this.people.map((_, n) => n).filter((n) => [...this.people[n]!.inbox.values()].some((updates) => updates.length > 0));
    for (let people = waiting(); people.length > 0; people = waiting()) this.deliver(people[pick() % people.length]!, pick());
    const [{ ydoc, editor }] = this.people as [Person];
    for (const person of this.people) {
      expect(this.read(person.ydoc)).toEqual(this.read(ydoc));
      expect(shown(person.editor.doc.blocks)).toEqual(shown(this.read(ydoc).blocks));
    }
    const before = Y.encodeStateVector(ydoc);
    const opened = new Y.Doc();
    Y.applyUpdate(opened, Y.encodeStateAsUpdate(ydoc));
    bindYDoc(opened, { ...this.#options, onRemoteTransaction: () => expect.unreachable("opening shows something else") });
    // Watching writes nothing.
    expect(Y.encodeStateVector(opened)).toEqual(before);
    expect(this.read(opened).blocks.length).toBe(editor.doc.blocks.length);
  }
}
