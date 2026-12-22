import type { Block } from "@molat/engine";
import { describe, expect, it } from "vitest";
import { fittingBlocks } from "../src/fitting-blocks.ts";

const text = (id: string, type = "paragraph"): Block => ({ id, type, content: [{ text: id }] });

/** Counts the times it is asked, and takes only blocks whose types are all allowed. */
function editorTaking(...types: string[]) {
  const asked = { times: 0 };
  const isTaken = (block: Block): boolean => types.includes(block.type) && (block.children ?? []).every(isTaken);
  return { asked, fits: (blocks: readonly Block[]) => ++asked.times > 0 && blocks.every(isTaken) };
}

describe("fittingBlocks", () => {
  it("replaces only the refused blocks, by what is in them", () => {
    const { fits } = editorTaking("paragraph", "heading");
    const quote: Block = { id: "q", type: "blockquote", children: [text("in"), text("h", "heading")] };
    const fitting = fittingBlocks([text("a", "heading"), quote, { id: "x", type: "chart" }, text("n", "note"), text("z")], fits, "paragraph");
    expect(fitting.map((block) => `${block.type} ${block.id}`)).toEqual(["heading a", "paragraph in", "heading h", "paragraph n", "paragraph z"]);
  });

  it("asks a bounded number of times however many blocks are refused, and keeps their text", () => {
    const { asked, fits } = editorTaking("paragraph");
    const fitting = fittingBlocks(Array.from({ length: 5000 }, (_, i) => text(`n${i}`, "note")), fits, "paragraph");
    expect(asked.times).toBeLessThanOrEqual(64);
    expect(fitting.map((block) => block.id)).toEqual(Array.from({ length: 5000 }, (_, i) => `n${i}`));
  });
});
