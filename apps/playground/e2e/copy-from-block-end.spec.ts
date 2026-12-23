import type { Block } from "@molat/engine";
import type { Page } from "@playwright/test";
import { expect, openPlain, select, test } from "./fixtures.ts";

// #1121: a copy that starts at the very end of a block, or holds only the break between two, pasted into `left|right`.

const paragraph = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const listItem = (id: string, text: string, ...rest: Block[]): Block => ({ id, type: "list_item", children: [paragraph(`${id}-text`, text), ...rest] });
const list = (id: string, ...children: Block[]): Block => ({ id, type: "bullet_list", children });

async function open(page: Page, inputMode: "auto" | "editcontext" | "contenteditable", blocks: Block[]): Promise<void> {
  await openPlain(page, inputMode);
  await page.evaluate((added) => {
    const { controller } = window.molat;
    const applied = controller.apply({ ops: [...added.map((block, index) => ({ type: "insert_block", parentId: null, index, block })), { type: "remove_block", blockId: "p1" }, { type: "remove_block", blockId: "p2" }], actor: { kind: "user", id: "e2e" } } as never);
    if (!applied.ok) throw new Error(JSON.stringify(applied.error));
  }, [paragraph("target", "leftright"), ...blocks] as never[]);
}

/** The document as nested lists of type and text. */
const shape = (page: Page): Promise<unknown[]> =>
  page.evaluate(() => {
    type Read = { type: string; content?: { text?: string; type?: string }[]; children?: Read[] };
    const read = ({ type, content, children }: Read): unknown => (children ? { [type]: children.map(read) } : `${type}: ${(content ?? []).map((inline) => inline.text ?? `<${inline.type}>`).join("")}`);
    return (window.molat.controller.doc.blocks as unknown as Read[]).map(read);
  });

const second = paragraph("a", "Second");
const said: Block = { id: "q", type: "blockquote", children: [paragraph("qt", "Said")] };
const nested = list("l", listItem("i", "Item", list("n", listItem("k", "Nested"))));
const split = ["paragraph: left", "paragraph: right"];
const withoutItsText = { bullet_list: [{ list_item: [{ bullet_list: [{ list_item: ["paragraph: Nested"] }] }] }] };

const cases: readonly [string, Block[], [string, number], [string, number], unknown[]][] = [
  ["the one item of a list, from the paragraph before it", [second, list("l", listItem("i", "Item one"))], ["a", 6], ["i-text", 8], ["paragraph: leftItem oneright"]],
  ["part of an item, from the paragraph before it", [second, list("l", listItem("i", "Item one"))], ["a", 6], ["i-text", 4], ["paragraph: leftItemright"]],
  ["a quote, from the paragraph before it", [second, said], ["a", 6], ["qt", 4], ["paragraph: leftSaidright"]],
  ["two items, which stay a list", [second, list("l", listItem("i", "One"), listItem("j", "Two"))], ["a", 6], ["j-text", 3], ["paragraph: left", { bullet_list: [{ list_item: ["paragraph: One"] }, { list_item: ["paragraph: Two"] }] }, "paragraph: right"]],
  ["the nested list and the block after it, from the end of the item's text", [nested, paragraph("b", "After")], ["i-text", 4], ["b", 5], ["paragraph: left", withoutItsText, "paragraph: Afterright"]],
  ["the one nested item, from the end of the item's text", [nested], ["i-text", 4], ["k-text", 6], ["paragraph: leftNestedright"]],
  ["the break after an empty paragraph", [paragraph("a"), paragraph("b", "Next")], ["a", 0], ["b", 0], split],
  ["the break before a list", [second, list("l", listItem("i", "Item one"))], ["a", 6], ["i-text", 0], split],
  ["the break between a quote and code", [said, { id: "c", type: "code_block", content: [{ text: "x" }] }], ["qt", 4], ["c", 0], split],
  ["the break before a nested list", [nested], ["i-text", 4], ["k-text", 0], split],
  ["the breaks around an empty line", [second, paragraph("m"), paragraph("b", "Next")], ["a", 6], ["b", 0], ["paragraph: left", "paragraph: ", "paragraph: right"]],
];

for (const [name, blocks, from, to, expected] of cases) {
  test(`copies ${name}`, async ({ page, inputMode, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await open(page, inputMode, blocks);
    const before = await shape(page);
    await select(page, from, to);
    await page.keyboard.press("ControlOrMeta+c");
    await select(page, ["target", 4]);
    await page.keyboard.press("ControlOrMeta+v");
    await expect.poll(() => shape(page)).toEqual([...expected, ...before.slice(1)]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => shape(page)).toEqual(before);
  });
}

test("a cut still carries the break it removes, and a paste puts it back", async ({ page, inputMode, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page, inputMode, [second, paragraph("b", "Next")]);
  const before = await shape(page);
  await select(page, ["a", 6], ["b", 0]);
  await page.keyboard.press("ControlOrMeta+x");
  await expect.poll(() => shape(page)).toEqual(["paragraph: leftright", "paragraph: SecondNext"]);
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(() => shape(page)).toEqual(before);
});
