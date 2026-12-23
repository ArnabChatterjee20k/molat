// The status of an answer that is still arriving, in a document longer than the window.
import { expect, test } from "./fixtures.ts";

test("stays in sight while an answer is written far above the end of a long document, and its Cancel works", async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const caret = { blockId: "start", offset: 0 };
    const lines = Array.from({ length: 80 }, (_, i) => ({ id: `line${i}`, type: "paragraph", content: [{ text: `Line ${i}` }] }));
    editor.apply({ ops: lines.map((block, i) => ({ type: "insert_block", parentId: null, index: editor.doc.blocks.length + i, block })), actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret } });
  });
  const count = () => page.evaluate(() => window.molatDemo.a.doc.blocks.length);
  const before = await count();
  await page.locator("#stream-sample").click();
  const status = page.locator("#stream-status-a .molat-stream-status-body");
  await expect(status).toBeInViewport({ ratio: 1 });
  await expect.poll(count).toBeGreaterThan(before);
  await expect(status).toBeInViewport({ ratio: 1 });
  await status.getByRole("button", { name: "Cancel" }).click();
  await expect(status).toBeHidden();
  expect(await count()).toBe(before);
});
