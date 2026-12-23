// Edits a listener makes in answer to a peer's change must not look through each other (#781). Counted, not timed: test-support/step-count.ts.
import { expect, it } from "vitest";
import * as Y from "yjs";
import type { Operation } from "@molat/engine";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";

const { bindYDoc } = await loadCounted(() => import("../src/index.ts"));

const type = (): Operation[] => [{ type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "x" }] }];

/** Delivers a change that one of two bindings on a Y.Doc answers with `count` edits. */
function answered(count: number) {
  const [peer, shared] = [new Y.Doc(), new Y.Doc()];
  const peerBinding = bindYDoc(peer, { onRemoteTransaction: () => {} });
  peerBinding.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "a", type: "paragraph", content: [] } }]);
  Y.applyUpdate(shared, Y.encodeStateAsUpdate(peer));
  let left = count;
  const answering = bindYDoc(shared, {
    onRemoteTransaction: () => {
      while (left-- > 0) answering.applyOperations(type());
    },
  });
  let heard = 0;
  bindYDoc(shared, { onRemoteTransaction: () => heard++ });
  peerBinding.applyOperations(type());
  const update = Y.encodeStateAsUpdate(peer);
  return () => {
    Y.applyUpdate(shared, update);
    expect(left).toBe(-1);
    expect(heard).toBeGreaterThan(0);
  };
}

it("8x as many edits in answer take about 8x the work", () => {
  answered(10)();
  const growth = measureGrowth(answered(250), answered(2000));
  expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
}, 60_000);
