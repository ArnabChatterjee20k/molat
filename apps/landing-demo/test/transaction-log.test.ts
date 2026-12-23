import type { Actor, Operation } from "@molat/engine";
import { describe, expect, it } from "vitest";
import { TransactionLog } from "../src/transaction-log.ts";

const ana: Actor = { kind: "user", id: "ana" };
const agent: Actor = { kind: "agent", id: "agent" };
const insert = (offset: number, text: string, blockId = "p1"): Operation => ({ type: "insert_inline", blockId, offset, inlines: [{ text }] });
const remove = (offset: number, length = 1): Operation => ({ type: "remove_inline", blockId: "p1", offset, length });

function logOf(...changes: (readonly [Actor, ...Operation[]])[]): string[] {
  const log = new TransactionLog();
  for (const [actor, ...ops] of changes) log.add({ actor, transaction: { ops, actor } });
  return log.lines.map((line) => `${line.author}: ${line.text}`);
}

describe("TransactionLog", () => {
  it("folds one actor's typing in one place into one line and says how many transactions it was", () => {
    expect(logOf([ana, insert(3, "a")], [ana, insert(4, "b")], [ana, insert(5, "c")])).toEqual(["ana: insert_inline p1 @3 +3 · 3 transactions"]);
    expect(logOf([ana, remove(5)], [ana, remove(4)])).toEqual(["ana: remove_inline p1 @4 −2 · 2 transactions"]);
  });

  it("starts a new line for another actor, place, block or kind of change", () => {
    expect(logOf([ana, insert(3, "a")], [agent, insert(4, "b")], [ana, insert(5, "c")])).toHaveLength(3);
    expect(logOf([ana, insert(3, "a")], [ana, insert(9, "b")], [ana, insert(10, "c", "p2")], [ana, remove(4)])).toHaveLength(4);
  });

  it("counts every transaction, folded or not, and says when a line is added", () => {
    const log = new TransactionLog();
    let calls = 0;
    log.onChange(() => calls++);
    for (const op of [insert(0, "a"), insert(1, "b"), insert(9, "c")]) log.add({ actor: ana, transaction: { ops: [op], actor: ana } });
    log.note("line cut");
    expect(log.count).toBe(3);
    expect(log.lines.map(({ number }) => number)).toEqual([2, 3, null]);
    expect(calls).toBe(4);
  });

  it("lists the operations of a transaction, cutting a long list, and ignores one without any", () => {
    expect(logOf([ana, insert(0, "ab"), { type: "set_block", blockId: "t1", attrs: { checked: true } }])).toEqual(["ana: insert_inline p1 @0 +2 · set_block t1 checked: true"]);
    expect(logOf([ana, remove(1), remove(1), remove(1), remove(1), remove(1)])[0]).toMatch(/ · 2 more$/);
    expect(logOf([ana])).toEqual([]);
  });
});
