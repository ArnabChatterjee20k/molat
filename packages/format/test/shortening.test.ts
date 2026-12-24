// The operations that take parts out of a text and keep the rest as the same characters.
import { createEditor, findBlock, type Inline } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { shorteningOps } from "../src/shortening.ts";

const link = [{ type: "link", attrs: { href: "https://example.com/a" } }];

function shorten(before: Inline[], after: Inline[]) {
  const ops = shorteningOps("a", before, after);
  if (!ops) return null;
  const editor = createEditor({ doc: { blocks: [{ id: "a", type: "paragraph", content: before }] } });
  expect(editor.apply({ ops, actor: editor.actor }).ok).toBe(true);
  expect(findBlock(editor.doc, "a")!.content).toEqual(after);
  return ops.map((op) => (op.type === "remove_inline" ? `- ${op.offset} ${op.length}` : op.type));
}

describe("shortening a text", () => {
  test("takes out only the brackets and the label of a link", () => {
    expect(shorten([{ text: "See [the docs][1] now" }], [{ text: "See " }, { text: "the docs", marks: link }, { text: " now" }])).toEqual(["- 13 4", "add_mark", "- 4 1"]);
  });

  test("doesn't keep letters of an image's description that are also in the text after it", () => {
    expect(shorten([{ text: "Look ![pic][1] in it" }], [{ text: "Lookin it" }])).toEqual(["- 4 11"]);
  });

  test("gives up when the text isn't a shorter one", () => {
    expect(shorten([{ text: "One" }], [{ text: "One two" }])).toBeNull();
    expect(shorten([{ text: "[1]" }], [])).toEqual(["- 0 3"]);
  });

  test("takes time linear in the text", () => {
    const cases: [string, string][] = [
      ["ab".repeat(150_000) + "[", "ab".repeat(70_000) + "c"],
      ["[".repeat(300_000), "[".repeat(150_000) + "x"],
      ["[a".repeat(150_000), "a".repeat(150_000)],
    ];
    for (const [before, after] of cases) expect(timeFastest(() => shorteningOps("a", [{ text: before }], [{ text: after }])).ms).toBeLessThan(timeBudgetMs());
  });
});
