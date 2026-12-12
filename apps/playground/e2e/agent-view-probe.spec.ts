// TEMPORARY probe for issue 90; removed before the PR is merged.
import { docText, expect, openPlain, select, test } from "./fixtures.ts";

test("probe: Backspace, Enter, ArrowLeft, Delete", async ({ page, inputMode: mode }) => {
  await openPlain(page, mode);
  await page.evaluate(() => {
    const w = window as unknown as { probeLog: string[]; molat: any };
    w.probeLog = [];
    const dom = () => {
      const s = document.getSelection();
      const n = s?.focusNode;
      const name = n ? (n.nodeType === 3 ? `#text"${n.textContent}"` : (n as Element).tagName + ((n as Element).getAttribute?.("data-block-id") ?? "")) : "null";
      return `${name}@${s?.focusOffset} view=${JSON.stringify(w.molat.view.selectionFromDOM())}`;
    };
    for (const t of ["keydown", "beforeinput", "input", "keyup"])
      document.addEventListener(t, (e: any) => w.probeLog.push(`${performance.now().toFixed(1)} ${t} ${e.key ?? e.inputType ?? ""} dom=${dom()} model=${JSON.stringify(w.molat.controller.selection)}`), true);
    document.addEventListener("selectionchange", () => w.probeLog.push(`${performance.now().toFixed(1)} selectionchange dom=${dom()} model=${JSON.stringify(w.molat.controller.selection)}`), true);
    w.molat.controller.subscribe((c: any) => w.probeLog.push(`${performance.now().toFixed(1)} change ops=${JSON.stringify(c.transaction.ops)} sel=${JSON.stringify(w.molat.controller.selection)}`));
  });
  await select(page, ["p2", 0]);
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Delete");
  const text = await docText(page);
  if (text !== "onetwo") console.log(`FAIL ${text.replace("\n", "|")}\n` + (await page.evaluate(() => (window as any).probeLog.join("\n"))));
  expect(text).toBe("onetwo");
});
