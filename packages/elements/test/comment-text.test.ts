import { commentLimits } from "@molat/backend";
import type { Doc } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { commentThreadsAt, detachedSelection, quoteSelection, threadSelection } from "../src/comment-text.ts";
import { caret, paragraph, range } from "./editor.ts";

const doc: Doc = {
  blocks: [
    { id: "p1", type: "paragraph", content: [{ text: "Hello " }, { text: "brave", marks: [{ type: "comment", attrs: { thread: "t1" } }] }, { text: " world" }] },
    paragraph("Second block", undefined, "p2"),
    paragraph("Third block", undefined, "p3"),
  ],
};

describe("quoteSelection", () => {
  test("quotes the words inside one block and names that block", () => {
    expect(quoteSelection(doc, range("p1", 6, 11))).toEqual({ quote: "brave", blockId: "p1" });
  });

  test("reads a backwards selection the same way", () => {
    expect(quoteSelection(doc, range("p1", 11, 6))).toEqual({ quote: "brave", blockId: "p1" });
  });

  test("joins the blocks a selection spans with line breaks, and starts in the first one in document order", () => {
    const forwards = { kind: "text", anchor: { blockId: "p1", offset: 6 }, head: { blockId: "p3", offset: 5 } } as const;
    const backwards = { kind: "text", anchor: { blockId: "p3", offset: 5 }, head: { blockId: "p1", offset: 6 } } as const;
    expect(quoteSelection(doc, forwards)).toEqual({ quote: "brave world\nSecond block\nThird", blockId: "p1" });
    expect(quoteSelection(doc, backwards)).toEqual({ quote: "brave world\nSecond block\nThird", blockId: "p1" });
  });

  test("quotes the text in selected blocks, and leaves out what has none", () => {
    const mixed: Doc = { blocks: [{ id: "rule", type: "horizontal_rule" }, ...doc.blocks, { id: "quote", type: "blockquote", children: [paragraph("Inside", undefined, "in")] }] };
    expect(quoteSelection(doc, { kind: "blocks", blockIds: ["p1"] })).toEqual({ quote: "Hello brave world", blockId: "p1" });
    expect(quoteSelection(mixed, { kind: "blocks", blockIds: ["rule", "p1", "p2", "p3", "quote"] })).toEqual({ quote: "Hello brave world\nSecond block\nThird block\nInside", blockId: "p1" });
    expect(quoteSelection(mixed, { kind: "blocks", blockIds: ["quote"] })).toEqual({ quote: "Inside", blockId: "in" });
  });

  test("blocks without text, with other text between them, or that aren't there have no quote", () => {
    const blank: Doc = { blocks: [{ id: "rule", type: "horizontal_rule" }, paragraph("", undefined, "empty")] };
    expect(quoteSelection(blank, { kind: "blocks", blockIds: ["rule", "empty"] })).toBeNull();
    expect(quoteSelection(doc, { kind: "blocks", blockIds: ["p1", "p3"] })).toBeNull();
    expect(quoteSelection(doc, { kind: "blocks", blockIds: ["missing"] })).toBeNull();
    expect(quoteSelection(doc, range("missing", 0, 2))).toBeNull();
  });

  test("a block id longer than a store takes is cut to the limit, so the words can still be commented on", () => {
    const id = "b".repeat(commentLimits.maxBlockIdChars + 1);
    const long: Doc = { blocks: [{ id, type: "paragraph", content: [{ text: "Hello" }] }] };
    expect(quoteSelection(long, { kind: "text", anchor: { blockId: id, offset: 0 }, head: { blockId: id, offset: 5 } })).toEqual({ quote: "Hello", blockId: id.slice(1) });
  });

  test("a long selection is cut to the store's limit without splitting a surrogate pair", () => {
    const emoji = "\u{1F600}";
    const long: Doc = { blocks: [paragraph(emoji.repeat(2000), undefined, "big"), paragraph("after", undefined, "next")] };
    const result = quoteSelection(long, { kind: "text", anchor: { blockId: "big", offset: 0 }, head: { blockId: "next", offset: 5 } })!;
    expect(result.quote.length).toBeLessThanOrEqual(commentLimits.maxQuoteChars);
    expect(result.quote.length).toBe(commentLimits.maxQuoteChars);
    expect(result.quote.endsWith(emoji)).toBe(true);
    // 1000 code units is 500 whole emoji: a cut at an odd count would leave half of one.
    const odd = quoteSelection({ blocks: [paragraph("a" + emoji.repeat(2000), undefined, "big")] }, range("big", 0, 4001))!;
    expect(odd.quote.length).toBe(commentLimits.maxQuoteChars - 1);
    expect(odd.quote.endsWith(emoji)).toBe(true);
  });
});

describe("commentThreadsAt", () => {
  test("lists the thread whose words the caret is in, or at the edge of", () => {
    expect(commentThreadsAt(doc, { blockId: "p1", offset: 8 })).toEqual(["t1"]);
    expect(commentThreadsAt(doc, { blockId: "p1", offset: 6 })).toEqual(["t1"]);
    expect(commentThreadsAt(doc, { blockId: "p1", offset: 11 })).toEqual(["t1"]);
  });

  test("lists none elsewhere", () => {
    expect(commentThreadsAt(doc, { blockId: "p1", offset: 2 })).toEqual([]);
    expect(commentThreadsAt(doc, { blockId: "p1", offset: 14 })).toEqual([]);
    expect(commentThreadsAt(doc, { blockId: "p2", offset: 2 })).toEqual([]);
    expect(commentThreadsAt(doc, { blockId: "missing", offset: 0 })).toEqual([]);
  });

  test("lists every thread over the same words once, in the order the marks are written", () => {
    const both: Doc = {
      blocks: [
        {
          id: "p1",
          type: "paragraph",
          content: [{ text: "shared", marks: [{ type: "comment", attrs: { thread: "a" } }, { type: "comment", attrs: { thread: "b" } }] }],
        },
      ],
    };
    expect(commentThreadsAt(both, { blockId: "p1", offset: 3 })).toEqual(["a", "b"]);
  });
});

describe("threadSelection and detachedSelection", () => {
  test("a thread in the text selects its words", () => {
    expect(threadSelection(doc, "t1")).toEqual(range("p1", 6, 11));
    expect(threadSelection(doc, "gone")).toBeNull();
  });

  test("a detached thread selects its quote where it is still in the block, else the start of the block", () => {
    expect(detachedSelection(doc, { quote: "Second", blockId: "p2" })).toEqual(range("p2", 0, 6));
    expect(detachedSelection(doc, { quote: "block", blockId: "p2" })).toEqual(range("p2", 7, 12));
    expect(detachedSelection(doc, { quote: "words that are gone", blockId: "p2" })).toEqual(range("p2", 0, 0));
    expect(detachedSelection(doc, { quote: "", blockId: "p2" })).toEqual(caret("p2", 0));
    expect(detachedSelection(doc, { quote: "x", blockId: "missing" })).toBeNull();
  });
});
