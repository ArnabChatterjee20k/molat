// Blocks copied, cut and dragged from one editor to another on the real clipboard: nothing on them is lost.
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { docText, expect, openPlain, select, test } from "./fixtures.ts";

test.beforeEach(({ context }) => context.grantPermissions(["clipboard-read", "clipboard-write"]));

/** A block of a type this version doesn't know, as a newer one would have saved it. */
const newer: Block = {
  id: "n",
  type: "callout_v9",
  attrs: { tone: "warn" },
  extra: { by: "v9" },
  children: [{ id: "in", type: "paragraph", content: [{ text: "inside", marks: [{ type: "glow", attrs: { size: 2 } }] }] }],
};

const blocksOf = (page: Page) => page.evaluate(() => window.molat.controller.doc.blocks as Block[]);
const withoutIds = ({ id: _, children, ...block }: Block): unknown => ({ ...block, ...(children ? { children: children.map(withoutIds) } : {}) });

/** "one", the newer block, "two". */
async function openNewer(page: Page, inputMode: Parameters<typeof openPlain>[1]): Promise<void> {
  await openPlain(page, inputMode);
  const result = await page.evaluate((block) => window.molat.controller.applyRemote({ ops: [{ type: "insert_block", block: JSON.parse(block) as Block, parentId: null, index: 1 }], actor: { kind: "user", id: "ben" } } as never).ok, JSON.stringify(newer));
  expect(result).toBe(true);
}

test("a block this version doesn't know is copied to another editor and cut back as it was", async ({ page, context, inputMode }) => {
  await openNewer(page, inputMode);
  await select(page, ["p1", 0], ["p2", 3]);
  await page.keyboard.press("ControlOrMeta+c");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("one\ninside\ntwo");
  const other = await context.newPage();
  await openPlain(other, inputMode);
  await select(other, ["p1", 0], ["p2", 3]);
  await other.keyboard.press("ControlOrMeta+v");
  await expect.poll(async () => (await blocksOf(other)).map(withoutIds)).toEqual((await blocksOf(page)).map(withoutIds));
  await other.keyboard.type("!");
  expect(await docText(other)).toMatch(/two!$/);

  await other.keyboard.press("ControlOrMeta+a");
  await other.keyboard.press("ControlOrMeta+x");
  await expect.poll(async () => (await blocksOf(other)).map(({ type, content }) => ({ type, content }))).toEqual([{ type: "paragraph", content: [] }]);
  await other.keyboard.press("ControlOrMeta+v");
  await expect.poll(async () => (await blocksOf(other)).map(({ type }) => type)).toEqual(["paragraph", "callout_v9", "paragraph"]);
  expect(withoutIds((await blocksOf(other))[1]!)).toEqual(withoutIds(newer));
});

test("Backspace over a block this version doesn't know still leaves it", async ({ page, inputMode }) => {
  await openNewer(page, inputMode);
  await select(page, ["p1", 1], ["p2", 1]);
  await page.keyboard.press("Backspace");
  expect((await blocksOf(page)).map(({ type }) => type)).toContain("callout_v9");
});

test("text dragged to an editor in another frame takes its blocks along", async ({ page, inputMode }) => {
  await openNewer(page, inputMode);
  await page.evaluate((src) => {
    const frame = document.createElement("iframe");
    Object.assign(frame, { id: "other", src });
    frame.style.cssText = "position:fixed;right:0;bottom:0;width:480px;height:300px;background:white";
    document.body.append(frame);
  }, `/editing.html?input=${inputMode}&doc=plain`);
  const other = page.frameLocator("#other");
  const target = other.locator('#editor [data-block-id="p2"]');
  await expect(target).toHaveText("two");
  await select(page, ["p1", 0], ["p2", 3]);
  const from = (await page.locator('#editor [data-block-id="p1"]').boundingBox())!;
  const to = (await target.boundingBox())!;
  await page.mouse.move(from.x + 8, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 18, from.y + from.height / 2 + 4, { steps: 4 });
  await page.mouse.move(to.x + 1, to.y + to.height / 2, { steps: 8 });
  await page.mouse.up();
  const dropped = () => page.evaluate(() => (document.querySelector("#other") as HTMLIFrameElement).contentWindow!.molat.controller.doc.blocks as Block[]);
  await expect.poll(async () => (await dropped()).map(({ type }) => type)).toEqual(["paragraph", "paragraph", "callout_v9", "paragraph"]);
  expect(withoutIds((await dropped())[2]!)).toEqual(withoutIds(newer));
  expect(await docText(page)).toBe("one\ninside\ntwo");
});

test("a list item cut with its sub-list and pasted back leaves the list as it was", async ({ page, inputMode }) => {
  await openPlain(page, inputMode);
  const item = (id: string, ...inside: Block[]): Block => ({ id: `${id}-item`, type: "list_item", children: [{ id, type: "paragraph", content: [{ text: id }] }, ...inside] });
  const list: Block = { id: "l", type: "bullet_list", children: [item("one"), item("two", { id: "n", type: "ordered_list", attrs: { start: 1 }, children: [item("deep"), item("dive")] }), item("three")] };
  expect(await page.evaluate((block) => window.molat.controller.applyRemote({ ops: [{ type: "insert_block", block: JSON.parse(block) as Block, parentId: null, index: 1 }], actor: { kind: "user", id: "ben" } } as never).ok, JSON.stringify(list))).toBe(true);
  const listNow = async () => withoutIds((await blocksOf(page)).find(({ type }) => type === "bullet_list")!);
  const before = await listNow();
  await select(page, ["two", 0], ["dive", 4]);
  await page.keyboard.press("ControlOrMeta+x");
  await expect.poll(() => docText(page)).not.toContain("deep");
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(listNow).toEqual(before);
});
