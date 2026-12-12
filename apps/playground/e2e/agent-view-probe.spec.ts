// TEMPORARY probe for issue #102; removed before the PR is merged.
import { expect, openPlain, select, test } from "./fixtures.ts";

for (const variant of ["auto", "visible"]) {
  test(`probe: caret moves left out of a block rendered in the same task (content-visibility ${variant})`, async ({ page, inputMode: mode }) => {
    await openPlain(page, mode);
    await select(page, ["p1", 3]);
    const result = await page.evaluate((v) => {
      const w = window as unknown as { molat: any };
      if (v === "visible") {
        const style = document.createElement("style");
        style.textContent = ".molat-top { content-visibility: visible !important; }";
        document.head.append(style);
      }
      // Enter renders a new block and puts the DOM caret at its start; then move left before any rendering update.
      w.molat.controller.run("splitBlock");
      const before = w.molat.view.selectionFromDOM();
      const fresh = document.querySelectorAll("[data-block-id]")[1] as Element & { checkVisibility?: (o: object) => boolean };
      const visible = fresh.checkVisibility?.({ contentVisibilityAuto: true });
      document.getSelection()!.modify("move", "backward", "character");
      const after = w.molat.view.selectionFromDOM();
      return { before, visible, after };
    }, variant);
    console.log(`PROBE ${variant} ${JSON.stringify(result)}`);
    expect(result.after?.head).toEqual({ blockId: "p1", offset: 3 });
  });
}
