import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Operation } from "@molat/engine";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { bindYDoc, readDoc, storedBlocksOfType, writeStoredAttrs } from "../src/index.ts";

const divider = (id: string, attrs: Record<string, never> | Record<string, number> = {}) => ({ id, type: "divider", attrs });

function docWith(...blocks: object[]): Y.Doc {
  const ydoc = new Y.Doc();
  const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
  binding.applyOperations(blocks.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block: block as never })));
  binding.destroy();
  return ydoc;
}

describe("stored attrs", () => {
  it("lists the blocks of a type with their attrs, ordered by id, and passes over what is not a block", () => {
    const ydoc = docWith(divider("b", { n: 2 }), { id: "p", type: "paragraph", content: [{ text: "x" }] }, divider("a"));
    const entries = ydoc.getMap("blocks");
    entries.set("text", "not a block");
    entries.set("early", new Y.Map([["type", "divider"]]));
    expect(storedBlocksOfType(ydoc, "divider")).toEqual([
      { id: "a", attrs: {} },
      { id: "b", attrs: { n: 2 } },
    ]);
  });

  it("writes attrs as an ordinary edit: an editor bound to the document gets one change, and a missing block is skipped", () => {
    const ydoc = docWith(divider("a", { n: 1 }), divider("b"));
    const received: Operation[][] = [];
    const origins: unknown[] = [];
    const binding = bindYDoc(ydoc, { onRemoteTransaction: (transaction) => received.push([...transaction.ops]) });
    ydoc.on("update", (_update: Uint8Array, origin: unknown) => origins.push(origin));
    writeStoredAttrs(ydoc, [{ id: "a", attrs: { n: 5 } }, { id: "gone", attrs: { n: 1 } }], "server");
    expect(origins).toEqual(["server"]);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject([{ type: "set_block", blockId: "a", attrs: { n: 5 } }]);
    expect(readDoc(ydoc).blocks.map((block) => block.attrs)).toEqual([{ n: 5 }, undefined]);
    binding.destroy();
  });

  it("finds the blocks of a large document within the time budget", () => {
    const ydoc = new Y.Doc();
    const entries = ydoc.getMap("blocks");
    ydoc.transact(() => {
      for (let i = 0; i < 100_000; i++) entries.set(`b${i}`, new Y.Map<unknown>([["type", i % 1000 === 0 ? "chart" : "divider"], ["parent", null], ["attrs", {}]]));
    });
    storedBlocksOfType(ydoc, "chart");
    const { ms, value } = timeFastest(() => storedBlocksOfType(ydoc, "chart"));
    expect(value).toHaveLength(100);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
