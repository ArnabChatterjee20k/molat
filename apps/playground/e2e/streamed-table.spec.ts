// A table in an answer that is streamed in (#1304): its cells are in its own columns from the moment it arrives.
import type { Block } from "@molat/engine";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const idsIn = (page: Page, pane: "a" | "b") => page.evaluate((pane) => window.molatDemo[pane].doc.blocks.map((block) => block.id), pane);
/** The answer's table, as the editor of `pane` has it. */
const tableIn = (page: Page, pane: "a" | "b", before: readonly string[]) =>
  page.evaluate(([pane, before]) => window.molatDemo[pane].doc.blocks.find((block) => block.type === "table" && !before.includes(block.id)) ?? null, [pane, before] as const) as Promise<Block | null>;

for (const kind of ["written directly", "suggested"] as const) {
  test(`a click in a table of an answer ${kind} changes nothing, and Cancel removes the answer`, async ({ page, inputMode }) => {
    await page.clock.install();
    await page.goto(`/?input=${inputMode}`);
    await page.waitForFunction(() => !!window.molatDemo);
    await page.evaluate((isSuggesting) => {
      const caret = { blockId: "start", offset: 0 };
      const editor = window.molatDemo.a;
      editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret } });
      if (isSuggesting) editor.run("setSuggesting", { on: true });
    }, kind === "suggested");
    const before = await idsIn(page, "a");
    // The page's own clock stands still from here, so the rest of the answer waits for the clicks.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await page.locator("#stream-sample").click();
    const status = page.locator("#stream-status-a .molat-stream-status-body");
    await expect(status).toBeVisible();
    await expect
      .poll(async () => {
        await page.clock.runFor(40);
        return tableIn(page, "a", before);
      }, { intervals: [0], timeout: 15_000 })
      .not.toBeNull();
    const arrived = await tableIn(page, "a", before);
    expect(arrived!.children!.map((child) => child.type)).toEqual(["table_column", "table_column", "table_row", "table_row", "table_row"]);

    for (const pane of ["a", "b"] as const) {
      const table = page.locator(`#pane-${pane} table`, { hasText: "Owner" });
      await expect(table.locator("tr").first().locator("th, td")).toHaveText(["Task", "Owner"]);
      await table.locator("td", { hasText: "Draft" }).click();
      await expect(page.locator(`#pane-${pane} .molat-view`)).toBeFocused();
      await page.clock.runFor(50);
      expect(await tableIn(page, "a", before)).toEqual(arrived);
      expect(await tableIn(page, "b", before)).toEqual(arrived);
    }

    await status.getByRole("button", { name: "Cancel" }).click();
    await expect(status).toBeHidden();
    for (const pane of ["a", "b"] as const) await expect.poll(() => idsIn(page, pane)).toEqual(before);
  });
}
