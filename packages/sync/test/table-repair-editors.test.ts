// Editors bound to Y.Docs repair tables on load and after a peer's change (#668): the text of a
// hidden cell becomes reachable on every replica, and the replicas end with the same doc.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createEditor, findBlock, tableGrid, type Block, type Doc, type Editor } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";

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
}

/** A replica that loads `update`: an editor made from its Y.Doc, bound to it. */
function load(update: Uint8Array, clientId: number): Peer {
  const ydoc = new Y.Doc();
  ydoc.clientID = clientId;
  Y.applyUpdate(ydoc, update);
  const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id: `u${clientId}` } });
  bindEditor(ydoc, editor);
  return { ydoc, editor };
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
});
