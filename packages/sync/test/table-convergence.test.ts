// Property (#273): replicas running table commands at once, with updates delivered in any order and
// repair run after remote changes, end with the same doc, and every table in it means a table:
// after repair, only gaps (a row insert meeting a column insert) are left, and one caption at most.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { applyTransaction, createState, findBlock, repairTables, runCommand, tableGrid, validateDoc } from "@molat/engine";
import type { Actor, Block, Doc, EditorState, Operation, Transaction } from "@molat/engine";
import { dropUnusedBytes } from "../../engine/src/block-id.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindYDoc, readDoc, type YDocBinding } from "../src/index.ts";

const fromNetwork = Symbol("network");

interface Replica {
  readonly name: string;
  readonly actor: Actor;
  readonly ydoc: Y.Doc;
  readonly binding: YDocBinding;
  state: EditorState;
}

/** Replicas of one doc, each an editor state bound to its own Y.Doc, with updates held until delivered. */
class Network {
  readonly replicas: Replica[] = [];
  readonly inFlight: { to: Replica; update: Uint8Array }[] = [];
  /** Where every replica starts from. */
  private readonly origin: Y.Doc;

  constructor(doc: Doc) {
    this.origin = new Y.Doc();
    this.origin.clientID = 100;
    const writer = bindYDoc(this.origin, { onRemoteTransaction: () => {} });
    writer.applyOperations(doc.blocks.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block })));
    writer.destroy();
  }

  add(name: string, clientId: number): Replica {
    const ydoc = new Y.Doc();
    ydoc.clientID = clientId;
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(this.origin), fromNetwork);
    const replica = { name, actor: { kind: "user", id: name }, ydoc, state: createState({ doc: readDoc(ydoc) }) } as Replica;
    (replica as { binding: YDocBinding }).binding = bindYDoc(ydoc, {
      onRemoteTransaction: (transaction: Transaction) => {
        const result = applyTransaction(replica.state, transaction, { origin: "remote" });
        if (!result.ok) throw new Error(`${name} refused a remote transaction (${result.error.code}): ${result.error.message}`);
        replica.state = result.value.state;
      },
    });
    ydoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === fromNetwork) return;
      for (const other of this.replicas) if (other !== replica) this.inFlight.push({ to: other, update });
    });
    this.replicas.push(replica);
    return replica;
  }

  deliver(pick: number): void {
    if (this.inFlight.length === 0) return;
    const [message] = this.inFlight.splice(pick % this.inFlight.length, 1);
    Y.applyUpdate(message!.to.ydoc, message!.update, fromNetwork);
  }

  settle(): void {
    while (this.inFlight.length > 0) this.deliver(0);
  }
}

/** Commits a local change: the replica's state moves on and the ops go to its Y.Doc. */
function commit(replica: Replica, result: ReturnType<typeof runCommand>): boolean {
  if (!result.ok) return false;
  replica.state = result.value.state;
  if (result.value.transaction.ops.length > 0) replica.binding.applyOperations(result.value.transaction.ops);
  return result.value.transaction.ops.length > 0;
}

function repair(replica: Replica): boolean {
  return commit(replica, repairTables(replica.state));
}

function tablesOf(doc: Doc): Block[] {
  return doc.blocks.filter((block) => block.type === "table");
}

const commands = [
  "insertRowBefore",
  "insertRowAfter",
  "insertColumnBefore",
  "insertColumnAfter",
  "deleteRow",
  "deleteColumn",
  "type",
  "toggleCaption",
  "mergeCells",
  "splitCell",
  "toggleHeaderRow",
  "toggleHeaderColumn",
  "insertCell",
] as const;

/** Runs one table command on a cell picked by `pick` from the replica's table, as it is on that replica. */
function edit(replica: Replica, command: (typeof commands)[number], pick: number): void {
  const table = findBlock(replica.state.doc, "t");
  if (!table) return;
  const grid = tableGrid(table);
  if (!grid.ok || grid.value.cells.length === 0) return;
  const cells = grid.value.cells;
  const cell = cells[pick % cells.length]!;
  const cellId = cell.block.id;
  if (command === "type") {
    const text = cell.block.children?.find((child) => child.content !== undefined);
    if (!text) return;
    commit(replica, applyTransaction(replica.state, { ops: [{ type: "insert_inline", blockId: text.id, offset: 0, inlines: [{ text: `${replica.name}${pick % 100}` }] }], actor: replica.actor }));
    return;
  }
  if (command === "mergeCells") {
    const other = cells[(pick >>> 4) % cells.length]!;
    commit(replica, runCommand(replica.state, "mergeCells", { cellIds: [cellId, other.block.id] }, replica.actor));
    return;
  }
  if (command === "insertCell") {
    const gaps = grid.value.problems.filter((problem) => problem.kind === "gap");
    if (gaps.length === 0) return;
    const { row, column } = gaps[pick % gaps.length]!;
    commit(replica, runCommand(replica.state, "insertCell", { tableId: table.id, row, column }, replica.actor));
    return;
  }
  commit(replica, runCommand(replica.state, command, { cellId }, replica.actor));
}

// Block ids come from crypto.getRandomValues; a run seeds them so a failing case replays exactly.
const webCrypto = (globalThis as unknown as { crypto: { getRandomValues(array: Uint8Array): Uint8Array } }).crypto;

function seedIds(seed: number): void {
  let state = seed >>> 0 || 1;
  vi.spyOn(webCrypto, "getRandomValues").mockImplementation((array: Uint8Array) => {
    for (let i = 0; i < array.length; i++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      array[i] = state & 0xff;
    }
    return array;
  });
  dropUnusedBytes();
}

type Step = { kind: "edit"; replica: number; command: number; pick: number } | { kind: "deliver"; pick: number } | { kind: "repair"; replica: number };

const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("edit" as const), replica: fc.nat(2), command: fc.nat(commands.length - 1), pick: fc.nat() }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("deliver" as const), pick: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("repair" as const), replica: fc.nat(2) }) },
);

/** A 3 × 3 table "t" with a header row, between two paragraphs, as insertTable writes one. */
function startingDoc(): Doc {
  const columns: Block[] = [0, 1, 2].map((c) => ({ id: `c${c}`, type: "table_column" }));
  const rows: Block[] = [0, 1, 2].map((r) => ({
    id: `r${r}`,
    type: "table_row",
    ...(r === 0 ? { attrs: { header: true } } : {}),
    children: [0, 1, 2].map((c) => ({ id: `x${r}${c}`, type: "table_cell", attrs: { column: `c${c}` }, children: [{ id: `p${r}${c}`, type: "paragraph", content: [{ text: `${r}${c}` }] }] })),
  }));
  return {
    blocks: [
      { id: "above", type: "paragraph", content: [{ text: "above" }] },
      { id: "t", type: "table", children: [...columns, ...rows] },
      { id: "below", type: "paragraph", content: [{ text: "below" }] },
    ],
  };
}

function runReplicas(count: number, steps: readonly Step[], seed: number): void {
  seedIds(seed);
  const net = new Network(startingDoc());
  const replicas = Array.from({ length: count }, (_, i) => net.add(`r${i}`, i + 1));
  const first = replicas[0]!;

  for (const step of steps) {
    if (step.kind === "deliver") net.deliver(step.pick);
    else if (step.kind === "repair") repair(replicas[step.replica % count]!);
    else edit(replicas[step.replica % count]!, commands[step.command]!, step.pick);
  }

  // Everyone repairs after the last remote change, at once, until nothing is left to repair.
  net.settle();
  for (let round = 0; ; round++) {
    const changed = replicas.map(repair).some(Boolean);
    net.settle();
    if (!changed) break;
    if (round >= 5) throw new Error("repair keeps changing the doc");
  }

  const expected = readDoc(first.ydoc);
  for (const replica of replicas) {
    expect(readDoc(replica.ydoc), `${replica.name} Y.Doc`).toEqual(expected);
    expect(replica.state.doc, `${replica.name} editor doc`).toEqual(expected);
  }
  const valid = validateDoc(expected, first.state.schema);
  expect(valid.ok ? "valid" : valid.error.message).toBe("valid");
  for (const table of tablesOf(expected)) {
    const grid = tableGrid(table);
    expect(grid.ok).toBe(true);
    if (!grid.ok) continue;
    expect(grid.value.problems.filter((problem) => problem.kind !== "gap"), JSON.stringify(table)).toEqual([]);
    expect(grid.value.isAnchored).toBe(true);
    expect(table.children!.filter((child) => child.type === "table_caption").length, "captions").toBeLessThanOrEqual(1);
  }
}

describe("concurrent table edits (property)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("row and column inserts and deletes on 2-3 replicas converge, and repair leaves only gaps", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 3 }), fc.array(stepArbitrary, { maxLength: 24 }), fc.integer(), (count, steps, seed) => {
        vi.restoreAllMocks();
        runReplicas(count, steps, seed);
      }),
      { numRuns: propertyRuns() },
    );
    // CI's 1000 runs take several seconds; the same allowance as the engine's history properties.
  }, 60_000);

  const step = (replica: number, command: (typeof commands)[number], pick = 0): Step => ({ kind: "edit", replica, command: commands.indexOf(command), pick });
  const deliver = (pick: number): Step => ({ kind: "deliver", pick });

  it("recorded: a row left with only a cell whose update hasn't arrived, while the row's type waits (#337)", () => {
    // r0 gets r1's first, third and last update. The merge leaves the new row one cell, which is in the second.
    runReplicas(2, [step(1, "insertRowBefore"), step(1, "insertColumnBefore"), step(1, "toggleHeaderRow"), deliver(0), deliver(582525669), step(1, "mergeCells", 178130928), deliver(173574535)], 0);
  });

  it("recorded: captions added at once, with a column inserted between them (#684)", () => {
    runReplicas(2, [step(1, "toggleCaption"), step(0, "deleteColumn"), step(1, "insertColumnBefore"), step(0, "toggleCaption")], 0);
  });
});

describe("repair racing a merge keeps every cell's text (#619)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Each row of table t as the ids of the cells covering its slots ("_" for a gap). */
  const shapeOf = (doc: Doc): string[] => {
    const grid = tableGrid(findBlock(doc, "t")!);
    if (!grid.ok) throw new Error(grid.error.message);
    return grid.value.rows.map((_, r) => Array.from({ length: grid.value.columnCount }, (_, c) => grid.value.cellAt(r, c)?.block.id ?? "_").join(" "));
  };
  const textOf = (doc: Doc, id: string): string | undefined => findBlock(doc, id)?.content?.map((inline) => ("text" in inline ? inline.text : "")).join("");

  /**
   * a merges `cellIds` into the first of them, then deletes that cell's column. b receives the delete
   * first: the merged cell's new column waits behind the merge, so on b it is a hidden cell (its column
   * is gone), and b repairs it. Then everything is delivered and every replica repairs until nothing changes.
   */
  function mergeRacingRepair(cellIds: readonly string[]): Replica[] {
    seedIds(7);
    const net = new Network(startingDoc());
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    expect(commit(a, runCommand(a.state, "mergeCells", { cellIds }, a.actor))).toBe(true);
    expect(commit(a, runCommand(a.state, "deleteColumn", { cellId: "x00" }, a.actor))).toBe(true);
    expect(net.inFlight.map((message) => message.to.name)).toEqual(["b", "b"]);
    net.deliver(1);
    const grid = tableGrid(findBlock(b.state.doc, "t")!);
    expect(grid.ok && grid.value.problems.some((problem) => problem.kind !== "gap" && problem.cellId === cellIds[0])).toBe(true);
    repair(b);
    net.settle();
    for (let round = 0; [a, b].map(repair).some(Boolean); round++) {
      net.settle();
      if (round >= 5) throw new Error("repair keeps changing the doc");
    }
    net.settle();
    for (const replica of [a, b]) {
      expect(replica.state.doc, replica.name).toEqual(readDoc(a.ydoc));
      expect(validateDoc(replica.state.doc, replica.state.schema).ok).toBe(true);
      const table = tableGrid(findBlock(replica.state.doc, "t")!);
      expect(table.ok && table.value.problems.filter((problem) => problem.kind !== "gap")).toEqual([]);
    }
    return [a, b];
  }

  it("a side-by-side merge whose cell another replica's repair finds hidden", () => {
    // The trace from #619: row 1 merged into x10, then column 0 deleted.
    const replicas = mergeRacingRepair(["x10", "x12"]);
    for (const replica of replicas) {
      for (const id of ["p10", "p11", "p12"]) expect(textOf(replica.state.doc, id), `${replica.name} ${id}`).toBe(id.slice(1));
      expect(findBlock(replica.state.doc, "x10")!.children!.map((child) => child.id)).toEqual(["p10", "p11", "p12"]);
      // b's repair put x10 in a new column (its attrs win over a's colspan), so row 1 keeps two gaps for a person to fill.
      expect(shapeOf(replica.state.doc), replica.name).toEqual(["x01 x02 r0.x10.column", "_ _ x10", "x21 x22 r2.x10.column"]);
    }
  });

  it("a vertical merge whose cell another replica's repair finds hidden", () => {
    // x00, x01, x10 and x11 merged into x00 (text moving down into it from row 1), then column 0 deleted.
    const replicas = mergeRacingRepair(["x00", "x11"]);
    for (const replica of replicas) {
      for (const id of ["p00", "p01", "p10", "p11"]) expect(textOf(replica.state.doc, id), `${replica.name} ${id}`).toBe(id.slice(1));
      expect(findBlock(replica.state.doc, "x00")!.children!.map((child) => child.id)).toEqual(["p00", "p01", "p10", "p11"]);
      // x00 sits in a new column, one row high as b's repair wrote it; the slots its merge covered are gaps.
      expect(shapeOf(replica.state.doc), replica.name).toEqual(["_ x02 x00", "_ x12 _", "x21 x22 r2.x00.column"]);
    }
  });
});

describe("the empty slot where a new row and a new column meet (#90)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows what both people type in it at once", () => {
    seedIds(3);
    const net = new Network(startingDoc());
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    expect(commit(a, runCommand(a.state, "insertRowAfter", { cellId: "x22" }, a.actor))).toBe(true);
    expect(commit(b, runCommand(b.state, "insertColumnAfter", { cellId: "x22" }, b.actor))).toBe(true);
    net.settle();
    for (const { state } of [a, b]) {
      const grid = tableGrid(findBlock(state.doc, "t")!);
      expect(grid.ok && grid.value.problems).toEqual([{ kind: "gap", row: 3, column: 3 }]);
    }

    for (const replica of [a, b]) {
      expect(commit(replica, runCommand(replica.state, "insertCell", { tableId: "t", row: 3, column: 3 }, replica.actor))).toBe(true);
      expect(commit(replica, runCommand(replica.state, "insertText", { text: `from ${replica.name}` }, replica.actor))).toBe(true);
    }
    net.settle();
    for (let round = 0; [a, b].map(repair).some(Boolean); round++) {
      net.settle();
      if (round >= 5) throw new Error("repair keeps changing the doc");
    }
    expect(a.state.doc).toEqual(b.state.doc);
    const grid = tableGrid(findBlock(a.state.doc, "t")!);
    if (!grid.ok) throw new Error(grid.error.message);
    expect(grid.value.problems).toEqual([]);
    // One is in the slot, the other beside it in a new column (repairTables).
    const texts = [3, 4].map((column) => grid.value.cellAt(3, column)!.block.children![0]!.content);
    expect(texts).toEqual(expect.arrayContaining([[{ text: "from a" }], [{ text: "from b" }]]));
  });
});

describe("blocks seen before the update that places them", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Recorded from the #273 property: a row inserted, a cell of it merged, the row deleted (its merged
  // cell moving down a row), with the delete delivered first. The insert then landed with the cell's
  // parent already deleted by the waiting delete, and the cell showed at the top level.
  it("a cell whose parent waits behind an earlier update is not shown at the top level", () => {
    runReplicas(
      2,
      [
        { kind: "edit", replica: 0, command: 1, pick: 0 },
        { kind: "edit", replica: 0, command: 8, pick: 1772338254 },
        { kind: "edit", replica: 0, command: 4, pick: 670033515 },
        { kind: "deliver", pick: 1742341784 },
      ],
      0,
    );
  });
});

describe("peers removing a container's last children at once (#618)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("deleting a table's last columns on two replicas at once leaves no empty row, and the empty table goes", () => {
    seedIds(1);
    const net = new Network(startingDoc());
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    expect(commit(a, runCommand(a.state, "deleteColumn", { cellId: "x10" }, a.actor))).toBe(true);
    expect(commit(a, runCommand(a.state, "deleteColumn", { cellId: "x11" }, a.actor))).toBe(true);
    expect(commit(b, runCommand(b.state, "deleteColumn", { cellId: "x12" }, b.actor))).toBe(true);
    // Before #618 the editor refused the peer's change here: its rows would have had no cells.
    net.settle();
    const expected = readDoc(a.ydoc);
    for (const replica of [a, b]) {
      expect(readDoc(replica.ydoc), `${replica.name} Y.Doc`).toEqual(expected);
      expect(replica.state.doc, `${replica.name} editor doc`).toEqual(expected);
    }
    expect(validateDoc(expected, a.state.schema).ok).toBe(true);
    expect(expected.blocks.map((block) => block.id)).toEqual(["above", "below"]);
  });

  it("two replicas deleting one column each keep the column neither deleted", () => {
    seedIds(2);
    const net = new Network(startingDoc());
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    expect(commit(a, runCommand(a.state, "deleteColumn", { cellId: "x10" }, a.actor))).toBe(true);
    expect(commit(b, runCommand(b.state, "deleteColumn", { cellId: "x12" }, b.actor))).toBe(true);
    net.settle();
    const expected = readDoc(a.ydoc);
    for (const replica of [a, b]) expect(replica.state.doc, `${replica.name} editor doc`).toEqual(expected);
    const grid = tableGrid(findBlock(expected, "t")!);
    expect(grid.ok && grid.value.cells.map((cell) => cell.block.id)).toEqual(["x01", "x11", "x21"]);
  });
});

describe("captions added at once (#361)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const captionsOf = (replica: Replica): string[] =>
    findBlock(replica.state.doc, "t")!.children!.filter((child) => child.type === "table_caption").map((caption) => caption.content!.map((inline) => ("text" in inline ? inline.text : "")).join(""));

  /** Each replica adds a caption and types into it, then they exchange updates and all repair at once. */
  function addCaptionsAtOnce(count: number, seed: number, typed: (i: number) => string): Replica[] {
    seedIds(seed);
    const net = new Network(startingDoc());
    const replicas = Array.from({ length: count }, (_, i) => net.add(`r${i}`, i + 1));
    replicas.forEach((replica, i) => {
      commit(replica, runCommand(replica.state, "toggleCaption", { cellId: "x00" }, replica.actor));
      const selection = replica.state.selection;
      const captionId = selection?.kind === "text" ? selection.head.blockId : "";
      if (typed(i)) commit(replica, applyTransaction(replica.state, { ops: [{ type: "insert_inline", blockId: captionId, offset: 0, inlines: [{ text: typed(i) }] }], actor: replica.actor }));
    });
    net.settle();
    for (const replica of replicas) expect(captionsOf(replica)).toHaveLength(count);
    for (let round = 0; replicas.map(repair).some(Boolean); round++) {
      net.settle();
      if (round >= 5) throw new Error("repair keeps changing the doc");
    }
    net.settle();
    return replicas;
  }

  it("two replicas' captions fold into one holding both texts, the same on both", () => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const [a, b] = addCaptionsAtOnce(2, seed, (i) => (i === 0 ? "Sales" : "2026"));
      const captions = captionsOf(a!);
      expect(captions).toHaveLength(1);
      expect([["Sales2026"], ["2026Sales"]]).toContainEqual(captions);
      expect(b!.state.doc).toEqual(a!.state.doc);
      expect(readDoc(b!.ydoc)).toEqual(a!.state.doc);
    }
  });

  it("a caption with columns between it and the first still folds (#661)", () => {
    // a inserts two columns at the table's start, then adds a caption; b adds one. Inserted at once at the
    // table's start, a column can sort between the two captions.
    seedIds(11);
    const net = new Network(startingDoc());
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    expect(commit(a, runCommand(a.state, "insertColumnBefore", { cellId: "x10" }, a.actor))).toBe(true);
    // The caret is in the new column: the second goes before it.
    expect(commit(a, runCommand(a.state, "insertColumnBefore", {}, a.actor))).toBe(true);
    expect(commit(a, runCommand(a.state, "toggleCaption", { cellId: "x10" }, a.actor))).toBe(true);
    expect(commit(b, runCommand(b.state, "toggleCaption", { cellId: "x10" }, b.actor))).toBe(true);
    net.settle();
    const types = findBlock(a.state.doc, "t")!.children!.map((child) => child.type);
    expect(types.slice(0, 3)).toEqual(["table_caption", "table_column", "table_caption"]);
    for (let round = 0; [a, b].map(repair).some(Boolean); round++) {
      net.settle();
      if (round >= 5) throw new Error("repair keeps changing the doc");
    }
    net.settle();
    for (const replica of [a, b]) {
      expect(captionsOf(replica), replica.name).toHaveLength(1);
      expect(replica.state.doc).toEqual(readDoc(a.ydoc));
    }
  });

  it("three replicas' empty captions fold into one", () => {
    const replicas = addCaptionsAtOnce(3, 9, () => "");
    for (const replica of replicas) {
      expect(captionsOf(replica)).toEqual([""]);
      expect(replica.state.doc).toEqual(replicas[0]!.state.doc);
    }
  });

  it("a caption after the rows is left as it is while the captions at the start fold, and a peer's typing in it stays (#636)", () => {
    seedIds(10);
    const start = startingDoc();
    const table = start.blocks[1]!;
    const net = new Network({ blocks: [start.blocks[0]!, { ...table, children: [...table.children!, { id: "capZ", type: "table_caption", content: [{ text: "Z" }] }] }, start.blocks[2]!] });
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    const insertCaption = (replica: Replica, id: string, text: string): void => {
      expect(commit(replica, applyTransaction(replica.state, { ops: [{ type: "insert_block", parentId: "t", index: 0, block: { id, type: "table_caption", content: [{ text }] } }], actor: replica.actor }))).toBe(true);
    };
    insertCaption(a, "capA", "A");
    insertCaption(b, "capB", "B");
    net.settle();
    // a folds the two captions at the start while b types into the caption after the rows.
    expect(repair(a)).toBe(true);
    expect(commit(b, applyTransaction(b.state, { ops: [{ type: "insert_inline", blockId: "capZ", offset: 1, inlines: [{ text: " typed" }] }], actor: b.actor }))).toBe(true);
    net.settle();
    for (let round = 0; [a, b].map(repair).some(Boolean); round++) {
      net.settle();
      if (round >= 5) throw new Error("repair keeps changing the doc");
    }
    net.settle();
    for (const replica of [a, b]) {
      expect(replica.state.doc, replica.name).toEqual(readDoc(a.ydoc));
      const captions = captionsOf(replica);
      expect([["AB", "Z typed"], ["BA", "Z typed"]]).toContainEqual(captions);
    }
  });
});
