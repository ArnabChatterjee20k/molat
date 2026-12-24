// Editors bound to Y.Docs repair tables on load and after a peer's change (#668): the text of a
// hidden cell becomes reachable on every replica, and the replicas end with the same doc.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createEditor, findBlock, tableGrid, type Block, type Doc, type Editor } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindEditor, bindYDoc, readDoc, type EditorBinding } from "../src/index.ts";
import { longestRepairWaitMs } from "../src/table-repair.ts";

const cell = (id: string, column: string, text: string): Block => ({ id, type: "table_cell", attrs: { column }, children: [{ id: `p${id}`, type: "paragraph", content: text ? [{ text }] : [] }] });
const row = (id: string, cells: Block[]): Block => ({ id, type: "table_row", children: cells });

/** "above", a 2 × 2 table t (cells a b / c d in columns c0 and c1), "below"; `extra` goes at the end of row r1. */
function tableDoc(extra: Block[] = []): Doc {
  return {
    blocks: [
      { id: "above", type: "paragraph", content: [{ text: "above" }] },
      {
        id: "t",
        type: "table",
        children: [{ id: "c0", type: "table_column" }, { id: "c1", type: "table_column" }, row("r0", [cell("a", "c0", "a"), cell("b", "c1", "b")]), row("r1", [cell("c", "c0", "c"), cell("d", "c1", "d"), ...extra])],
      },
      { id: "below", type: "paragraph", content: [{ text: "below" }] },
    ],
  };
}

/** A Y.Doc holding `doc` as stored, written by a binding with no editor (so nothing repairs it). */
function storedUpdate(doc: Doc): Uint8Array {
  const ydoc = new Y.Doc();
  const writer = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
  writer.applyOperations(doc.blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })));
  writer.destroy();
  return Y.encodeStateAsUpdate(ydoc);
}

interface Peer {
  readonly ydoc: Y.Doc;
  readonly editor: Editor;
  readonly binding: EditorBinding;
}

/** A replica that loads `update`: an editor made from its Y.Doc, bound to it, which may write unless told otherwise. */
function load(update: Uint8Array, clientId: number, canWrite = true): Peer {
  const ydoc = new Y.Doc();
  ydoc.clientID = clientId;
  Y.applyUpdate(ydoc, update);
  const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id: `u${clientId}` } });
  return { ydoc, editor, binding: bindEditor(ydoc, editor, { canWrite }) };
}

/** Sends each replica what the others have that it doesn't, until nothing is left. */
function exchange(peers: readonly Peer[]): void {
  for (let round = 0; round < 5; round++) {
    let sent = false;
    for (const from of peers) {
      for (const to of peers) {
        if (from === to) continue;
        const update = Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc));
        const before = Y.encodeStateVector(to.ydoc);
        Y.applyUpdate(to.ydoc, update);
        if (!sameVector(before, Y.encodeStateVector(to.ydoc))) sent = true;
      }
    }
    if (!sent) return;
  }
  throw new Error("the replicas keep changing");
}

function sameVector(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function expectConverged(peers: readonly Peer[]): Doc {
  const expected = readDoc(peers[0]!.ydoc);
  for (const peer of peers) {
    expect(readDoc(peer.ydoc)).toEqual(expected);
    expect(peer.editor.doc).toEqual(expected);
  }
  return expected;
}

function isShown(doc: Doc, cellId: string): boolean {
  const grid = tableGrid(findBlock(doc, "t")!);
  return grid.ok && grid.value.placeOfCell(cellId) !== undefined;
}

describe("bound editors repair tables (#668)", () => {
  it("two replicas loading a table with a hidden cell both show its text, and agree", () => {
    // o names a column that no longer exists: before repair ran, its text could not be reached.
    const update = storedUpdate(tableDoc([cell("o", "gone", "hidden text")]));
    expect(isShown(readDoc((() => { const ydoc = new Y.Doc(); Y.applyUpdate(ydoc, update); return ydoc; })()), "o")).toBe(false);
    const peers = [load(update, 1), load(update, 2)];
    for (const peer of peers) {
      expect(isShown(peer.editor.doc, "o")).toBe(true);
      // The repair reached the replica's own Y.Doc before any exchange.
      expect(readDoc(peer.ydoc)).toEqual(peer.editor.doc);
    }
    exchange(peers);
    const doc = expectConverged(peers);
    expect(isShown(doc, "o")).toBe(true);
    expect(JSON.stringify(doc)).toContain("hidden text");
  });

  it("a peer's row typed into a column this replica deleted at the same time: both replicas show the text, and agree", () => {
    const update = storedUpdate(tableDoc());
    const [a, b] = [load(update, 1), load(update, 2)];
    expect(a.editor.run("deleteColumn", { cellId: "b" }).ok).toBe(true);
    expect(b.editor.run("insertRowAfter", { cellId: "d" }).ok).toBe(true);
    const grid = tableGrid(findBlock(b.editor.doc, "t")!);
    const newCell = grid.ok ? grid.value.cellAt(2, 1)!.block : undefined;
    const paragraph = newCell!.children![0]!.id;
    expect(b.editor.apply({ ops: [{ type: "insert_inline", blockId: paragraph, offset: 0, inlines: [{ text: "typed by b" }] }], actor: b.editor.actor }).ok).toBe(true);
    exchange([a, b]);
    const doc = expectConverged([a, b]);
    expect(isShown(doc, newCell!.id)).toBe(true);
    expect(JSON.stringify(doc)).toContain("typed by b");
    const repaired = tableGrid(findBlock(doc, "t")!);
    expect(repaired.ok && repaired.value.problems.filter((problem) => problem.kind !== "gap")).toEqual([]);
  });

  it("text typed in an empty hidden cell while someone else's repair removes it stays, whichever arrives first (#708)", () => {
    const linesOf = (blocks: readonly Block[]): string[] => blocks.flatMap((block) => (block.children ? linesOf(block.children) : (block.content ?? []).map((inline) => ("text" in inline ? inline.text : ""))));
    const send = (from: Peer, to: Peer): void => Y.applyUpdate(to.ydoc, Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc)));
    for (const text of ["typed", ""]) {
      for (const isRepairFirst of [true, false]) {
        for (const make of ["insertRowAfter", "splitCell"] as const) {
          const [a, b] = [load(storedUpdate(tableDoc()), 1), load(storedUpdate(tableDoc()), 2)];
          exchange([a, b]);
          if (make === "splitCell") {
            // The merged cell's text goes in its first cell, so splitting it makes empty ones.
            expect(a.editor.run("mergeCells", { cellIds: ["b", "d"] }).ok).toBe(true);
            exchange([a, b]);
          }
          const known = new Set(findBlock(b.editor.doc, "t")!.children!.flatMap((child) => (child.children ?? []).map(({ id }) => id)));
          // One deletes the column, while the other makes an empty cell in it.
          expect(a.editor.run("deleteColumn", { cellId: "b" }).ok).toBe(true);
          expect(b.editor.run(make, { cellId: make === "splitCell" ? "b" : "d" }).ok).toBe(true);
          const made = findBlock(b.editor.doc, "t")!.children!.flatMap((child) => child.children ?? []).filter(({ id }) => !known.has(id)).at(-1)!;
          const line = made.children![0]!.id;
          const type = (): void => {
            if (text) expect(b.editor.apply({ ops: [{ type: "insert_inline", blockId: line, offset: 0, inlines: [{ text }] }], actor: b.editor.actor }).ok).toBe(true);
          };
          if (isRepairFirst) {
            send(b, a);
            expect(findBlock(a.editor.doc, made.id)).toBeUndefined();
            type();
          } else {
            type();
          }
          exchange([a, b]);
          const doc = expectConverged([a, b]);
          const name = `${make}, ${isRepairFirst ? "repair" : "text"} first`;
          expect(linesOf(doc.blocks).filter((each) => each === "typed"), name).toEqual(text ? ["typed"] : []);
          const grid = tableGrid(findBlock(doc, "t")!);
          expect(grid.ok && grid.value.problems.filter((problem) => problem.kind !== "gap"), name).toEqual([]);
          // With nothing typed the deleted column stays deleted, and no line is left over.
          if (!text) expect([doc.blocks.map(({ id }) => id), grid.ok && grid.value.columnCount], name).toEqual([["above", "t", "below"], 1]);
        }
      }
    }
  });

  it("writes nothing when no table needs it: a peer's typing, or a peer's change outside a table", () => {
    const update = storedUpdate(tableDoc());
    const [a, b] = [load(update, 1), load(update, 2)];
    const heard: string[] = [];
    b.editor.subscribe((change) => heard.push(change.actor.id));
    a.editor.apply({ ops: [{ type: "insert_inline", blockId: "pa", offset: 1, inlines: [{ text: "x" }] }], actor: a.editor.actor });
    a.editor.apply({ ops: [{ type: "set_block", blockId: "above", blockType: "heading", attrs: { level: 1 } }], actor: a.editor.actor });
    const updates = countUpdates(b.ydoc);
    exchange([a, b]);
    expect(heard).toEqual(["sync"]);
    expect(updates.own).toBe(0);
    expectConverged([a, b]);
  });

  it("binding the same editor again, with or without an edit in between, keeps the two equal", () => {
    const peer = load(storedUpdate(tableDoc([cell("o", "gone", "hidden text")])), 1);
    let { binding } = peer;
    for (const text of ["", "x", ""]) {
      binding.destroy();
      binding = bindEditor(peer.ydoc, peer.editor, { canWrite: true });
      if (text) peer.editor.apply({ ops: [{ type: "insert_inline", blockId: "above", offset: 0, inlines: [{ text }] }], actor: peer.editor.actor });
      expect(readDoc(peer.ydoc)).toEqual(peer.editor.doc);
    }
    expect(isShown(peer.editor.doc, "o")).toBe(true);
  });

  it("leaves nothing listening when the repair can't be written while binding", () => {
    // The editor holds a doc the Y.Doc doesn't, so writing its repair fails.
    const ydoc = new Y.Doc();
    const editor = createEditor({ doc: tableDoc([cell("o", "gone", "hidden text")]) });
    expect(() => bindEditor(ydoc, editor, { canWrite: true })).toThrow();
    const before = editor.doc;
    Y.applyUpdate(ydoc, storedUpdate({ blocks: [{ id: "new", type: "paragraph", content: [{ text: "new" }] }] }));
    expect(editor.doc).toBe(before);
    expect(() => editor.run("undo")).not.toThrow();
  });
});

/** Counts the updates `ydoc` makes itself, as opposed to those `exchange` applies to it. */
function countUpdates(ydoc: Y.Doc): { own: number } {
  const count = { own: 0 };
  ydoc.on("update", (_update: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    if (transaction.local) count.own++;
  });
  return count;
}

/** Sends the reader what `writer` has. The reader sends nothing back, as when a server refuses its changes. */
function deliver(writer: Peer, reader: Peer): void {
  Y.applyUpdate(reader.ydoc, Y.encodeStateAsUpdate(writer.ydoc, Y.encodeStateVector(reader.ydoc)));
}

describe("a client that can't write (#688 review)", () => {
  // Concurrent repairs are settled by client id, so each order is tried.
  for (const [readerId, writerId] of [[9, 2], [2, 9]] as const) {
    it(`never writes a repair, and follows the writer's (reader ${readerId}, writer ${writerId})`, () => {
      const update = storedUpdate(tableDoc([cell("o", "gone", "hidden text")]));
      const reader = load(update, readerId, false);
      const updates = countUpdates(reader.ydoc);
      expect(isShown(reader.editor.doc, "o")).toBe(false);
      expect(reader.editor.doc).toEqual(readDoc(reader.ydoc));
      const writer = load(update, writerId);
      deliver(writer, reader);
      expect(isShown(reader.editor.doc, "o")).toBe(true);
      expectConverged([writer, reader]);
      // The writer deletes the column the repair added: the reader's copy loses it too.
      expect(writer.editor.run("deleteColumn", { cellId: "o" }).ok).toBe(true);
      deliver(writer, reader);
      expect(findBlock(expectConverged([writer, reader]), "o") ?? null).toBeNull();
      expect(updates.own).toBe(0);
    });

    it(`writes nothing after two editors' racing changes (reader ${readerId}, writer ${writerId})`, () => {
      const update = storedUpdate(tableDoc());
      const reader = load(update, readerId, false);
      const updates = countUpdates(reader.ydoc);
      const [writer, other] = [load(update, writerId), load(update, 5)];
      writer.editor.run("deleteColumn", { cellId: "b" });
      other.editor.run("insertRowAfter", { cellId: "d" });
      const grid = tableGrid(findBlock(other.editor.doc, "t")!);
      const typedCell = grid.ok ? grid.value.cellAt(2, 1)!.block : undefined;
      other.editor.apply({ ops: [{ type: "insert_inline", blockId: typedCell!.children![0]!.id, offset: 0, inlines: [{ text: "typed" }] }], actor: other.editor.actor });
      deliver(writer, reader);
      deliver(other, reader);
      // The reader has both changes before anyone repaired them.
      expect(isShown(reader.editor.doc, typedCell!.id)).toBe(false);
      exchange([writer, other]);
      deliver(writer, reader);
      expect(isShown(expectConverged([writer, other, reader]), typedCell!.id)).toBe(true);
      expect(updates.own).toBe(0);
    });
  }

  it("is the default, so a host that doesn't say writes no repair", () => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, storedUpdate(tableDoc([cell("o", "gone", "hidden text")])));
    const updates = countUpdates(ydoc);
    bindEditor(ydoc, createEditor({ doc: readDoc(ydoc) }));
    expect(updates.own).toBe(0);
  });

  it("follows a role that changes while connected", () => {
    const damage = (peer: Peer, id: string) => {
      const writer = bindYDoc(peer.ydoc, { onRemoteTransaction: () => {} });
      writer.applyOperations([{ type: "insert_block", parentId: "r0", index: 2, block: cell(id, "gone", id) }]);
      writer.destroy();
    };
    const source = load(storedUpdate(tableDoc()), 1, false);
    const peer = load(Y.encodeStateAsUpdate(source.ydoc), 2);
    const updates = countUpdates(peer.ydoc);
    peer.binding.setCanWrite(false);
    damage(source, "o");
    deliver(source, peer);
    expect(updates.own).toBe(0);
    expect(isShown(peer.editor.doc, "o")).toBe(false);
    // Allowed to write again: what needs repair is repaired at once.
    peer.binding.setCanWrite(true);
    expect(isShown(peer.editor.doc, "o")).toBe(true);
    expect(updates.own).toBeGreaterThan(0);
    exchange([source, peer]);
    expectConverged([source, peer]);
    // A binding that was destroyed repairs nothing.
    peer.binding.setCanWrite(false);
    damage(source, "o2");
    deliver(source, peer);
    peer.binding.destroy();
    updates.own = 0;
    peer.binding.setCanWrite(true);
    expect(updates.own).toBe(0);
  });
});

/** The cells of table t that are in it but not shown. */
function hiddenCells(doc: Doc): string[] {
  const table = findBlock(doc, "t");
  const grid = table && tableGrid(table);
  return grid?.ok ? grid.value.problems.flatMap((problem) => (problem.kind === "gap" ? [] : [problem.cellId])) : [];
}

describe("an undo that brings back a cell whose column someone deleted (#707)", () => {
  /** Ann removes the second row while Ben removes the second column; Cy only watches. */
  function rowAndColumnGone() {
    const update = storedUpdate(tableDoc());
    const [ann, ben, cy] = [load(update, 1), load(update, 2), load(update, 3, false)] as const;
    expect(ann.editor.run("deleteRow", { cellId: "c" }).ok).toBe(true);
    expect(ben.editor.run("deleteColumn", { cellId: "b" }).ok).toBe(true);
    exchange([ann, ben, cy]);
    return { ann, ben, cy };
  }

  it("shows the cell at once, without waiting for anyone, and everyone gets it", () => {
    const { ann, ben, cy } = rowAndColumnGone();
    expect(ann.editor.run("undo").ok).toBe(true);
    expect(isShown(ann.editor.doc, "d")).toBe(true);
    expect(ann.editor.doc).toEqual(readDoc(ann.ydoc));
    exchange([ann, ben, cy]);
    expect(isShown(expectConverged([ann, ben, cy]), "d")).toBe(true);
  });

  it.each([["at once", false], ["after everyone has the repair", true]])("undo and redo go on working %s", (_when, isShared) => {
    const { ann, ben, cy } = rowAndColumnGone();
    for (const [command, rows] of [["undo", 2], ["redo", 1], ["undo", 2], ["redo", 1], ["undo", 2]] as const) {
      expect(ann.editor.run(command).ok).toBe(true);
      expect(findBlock(ann.editor.doc, "t")!.children!.filter(({ type }) => type === "table_row")).toHaveLength(rows);
      expect(hiddenCells(ann.editor.doc)).toEqual([]);
      if (isShared) exchange([ann, ben, cy]);
    }
    exchange([ann, ben, cy]);
    expect(isShown(expectConverged([ann, ben, cy]), "d")).toBe(true);
  });

  it("writes nothing for a client that can't write", () => {
    const { ann, ben, cy } = rowAndColumnGone();
    ann.binding.setCanWrite(false);
    ann.editor.run("undo");
    expect(hiddenCells(ann.editor.doc)).toEqual(["d"]);
    exchange([ann, ben, cy]);
    expect(isShown(expectConverged([ann, ben, cy]), "d")).toBe(true);
  });

  it("no edit, undo or redo leaves a cell hidden, and all end the same (property)", () => {
    const step = fc.record({
      who: fc.nat({ max: 1 }),
      command: fc.constantFrom("insertColumnAfter", "insertRowBefore", "insertRowAfter", "deleteColumn", "deleteRow", "type", "undo", "undo", "redo", "exchange", "exchange"),
      cell: fc.nat(),
    });
    fc.assert(
      fc.property(fc.array(step, { maxLength: 14 }), (steps) => {
        const update = storedUpdate(tableDoc());
        const peers = [load(update, 1), load(update, 2), load(update, 3, false)] as const;
        for (const { who, command, cell: pick } of steps) {
          const { editor, ydoc } = peers[who as 0 | 1];
          const cells = (findBlock(editor.doc, "t")?.children ?? []).flatMap(({ type, children }) => (type === "table_row" ? children! : []));
          const target = cells[pick % cells.length];
          if (command === "exchange") exchange(peers);
          else if (command === "undo" || command === "redo") editor.run(command);
          else if (target === undefined) continue;
          else if (command === "type") editor.apply({ ops: [{ type: "insert_inline", blockId: target.children![0]!.id, offset: 0, inlines: [{ text: "x" }] }], actor: editor.actor });
          else editor.run(command, { cellId: target.id });
          expect(hiddenCells(editor.doc)).toEqual([]);
          expect(editor.doc).toEqual(readDoc(ydoc));
        }
        exchange(peers);
        expect(hiddenCells(expectConverged(peers))).toEqual([]);
      }),
      { numRuns: propertyRuns() },
    );
  });
});

describe("a row that arrives before its column (#709)", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => void vi.useRealTimers());

  /** Ann adds a third column, and Ben a row above with "typed" in it. Cy, who can write, has neither. */
  function columnThenRow() {
    const update = storedUpdate(tableDoc());
    const [ann, ben, cy] = [load(update, 1), load(update, 2), load(update, 3)] as const;
    const sentBy = (peer: Peer): Uint8Array[] => {
      const sent: Uint8Array[] = [];
      peer.ydoc.on("update", (each: Uint8Array, _origin: unknown, _doc: Y.Doc, { local }: Y.Transaction) => void (local && sent.push(each)));
      return sent;
    };
    const [column, row] = [sentBy(ann), sentBy(ben)];
    expect(ann.editor.run("insertColumnAfter", { cellId: "b" }).ok).toBe(true);
    for (const each of column) Y.applyUpdate(ben.ydoc, each);
    expect(ben.editor.run("insertRowBefore", { cellId: "b" }).ok).toBe(true);
    const typedCell = findBlock(ben.editor.doc, "t")!.children!.find(({ type }) => type === "table_row")!.children![2]!;
    ben.editor.apply({ ops: [{ type: "insert_inline", blockId: typedCell.children![0]!.id, offset: 0, inlines: [{ text: "typed" }] }], actor: ben.editor.actor });
    return { update, ann, ben, cy, column, row, typedCell: typedCell.id, columnId: String(typedCell.attrs!.column) };
  }
  const columnsOf = ({ editor }: Peer): number => findBlock(editor.doc, "t")!.children!.filter(({ type }) => type === "table_column").length;

  it("ends in that column, with no extra one", () => {
    const { ann, ben, cy, column, row, typedCell, columnId } = columnThenRow();
    const updates = countUpdates(cy.ydoc);
    for (const each of row) Y.applyUpdate(cy.ydoc, each);
    expect(hiddenCells(cy.editor.doc)).toEqual([typedCell]);
    for (const each of column) Y.applyUpdate(cy.ydoc, each);
    expect(updates.own).toBe(0);
    expect(findBlock(cy.editor.doc, typedCell)!.attrs).toEqual({ column: columnId });
    vi.advanceTimersByTime(2 * longestRepairWaitMs);
    expect(updates.own).toBe(0);
    exchange([ann, ben, cy]);
    expectConverged([ann, ben, cy]);
    expect(columnsOf(cy)).toBe(3);
  });

  it("goes on waiting when the host says again that the client can write", () => {
    const { cy, column, row, typedCell, columnId } = columnThenRow();
    for (const each of row) Y.applyUpdate(cy.ydoc, each);
    cy.binding.setCanWrite(true);
    expect(hiddenCells(cy.editor.doc)).toEqual([typedCell]);
    for (const each of column) Y.applyUpdate(cy.ydoc, each);
    expect(findBlock(cy.editor.doc, typedCell)!.attrs).toEqual({ column: columnId });
    expect(columnsOf(cy)).toBe(3);
  });

  it("is shown after a while when the column never comes, and all agree when it comes after that", () => {
    const { ann, ben, cy, row, typedCell } = columnThenRow();
    for (const each of row) Y.applyUpdate(cy.ydoc, each);
    // More changes don't put the repair off.
    vi.advanceTimersByTime(longestRepairWaitMs - 1);
    cy.editor.apply({ ops: [{ type: "set_block", blockId: "above", blockType: "heading", attrs: { level: 1 } }], actor: cy.editor.actor });
    expect(hiddenCells(cy.editor.doc)).toEqual([typedCell]);
    vi.advanceTimersByTime(1);
    expect(isShown(cy.editor.doc, typedCell)).toBe(true);
    expect(cy.editor.doc).toEqual(readDoc(cy.ydoc));
    exchange([ann, ben, cy]);
    expect(hiddenCells(expectConverged([ann, ben, cy]))).toEqual([]);
  });

  it("waits for updates the document already held back when it was opened", () => {
    const { update, ben, column, row, typedCell, columnId } = columnThenRow();
    // Another row, next to text of the new column: Yjs holds it back until the column is there.
    expect(ben.editor.run("insertRowAfter", { cellId: "b" }).ok).toBe(true);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, update);
    for (const each of row) Y.applyUpdate(ydoc, each);
    ydoc.clientID = 4;
    expect(ydoc.store.pendingStructs).not.toBeNull();
    const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id: "dee" } });
    const dee: Peer = { ydoc, editor, binding: bindEditor(ydoc, editor, { canWrite: true }) };
    const updates = countUpdates(ydoc);
    expect(hiddenCells(editor.doc)).toEqual([typedCell]);
    for (const each of column) Y.applyUpdate(ydoc, each);
    expect(ydoc.store.pendingStructs).toBeNull();
    expect(updates.own).toBe(0);
    expect(findBlock(editor.doc, typedCell)!.attrs).toEqual({ column: columnId });
    vi.advanceTimersByTime(2 * longestRepairWaitMs);
    exchange([ben, dee]);
    expectConverged([ben, dee]);
    expect(columnsOf(dee)).toBe(3);
  });

  it("is left alone once the client can't write, or its binding is gone", () => {
    for (const end of [(peer: Peer) => peer.binding.setCanWrite(false), (peer: Peer) => peer.binding.destroy()]) {
      const { cy, row } = columnThenRow();
      const updates = countUpdates(cy.ydoc);
      for (const each of row) Y.applyUpdate(cy.ydoc, each);
      expect(vi.getTimerCount()).toBe(1);
      end(cy);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(2 * longestRepairWaitMs);
      expect(updates.own).toBe(0);
    }
  });
});
