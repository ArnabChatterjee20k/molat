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

  it("finds the one refused block among others made up alike", () => {
    const fits = (blocks: readonly Block[]) => blocks.every((block) => block.id !== "n70");
    const quotes = Array.from({ length: 100 }, (_, i): Block => ({ id: `n${i}`, type: "blockquote", children: [text(`t${i}`)] }));
    const fitting = fittingBlocks(quotes, fits, "paragraph");
    expect(fitting.filter((block) => block.type !== "blockquote").map((block) => block.id)).toEqual(["t70"]);
    expect(fitting).toHaveLength(100);
  });

  it("asks at most 64 times about blocks of ever different make-up, and keeps their text", () => {
    const { asked, fits } = editorTaking("paragraph");
    const odd = Array.from({ length: 200 }, (_, i): Block => ({ id: `q${i}`, type: "blockquote", children: [text(`t${i}`, `type${i}`)] }));
    expect(fittingBlocks(odd, fits, "paragraph").map((block) => block.id)).toEqual(odd.map((block) => block.children![0]!.id));
    expect(asked.times).toBeLessThanOrEqual(64);
  });

  it("asks a bounded number of times however many blocks are refused, and keeps their text", () => {
    const { asked, fits } = editorTaking("paragraph");
    const fitting = fittingBlocks(Array.from({ length: 5000 }, (_, i) => text(`n${i}`, "note")), fits, "paragraph");
    expect(asked.times).toBeLessThanOrEqual(3);
    expect(fitting.map((block) => block.id)).toEqual(Array.from({ length: 5000 }, (_, i) => `n${i}`));
  });
});
