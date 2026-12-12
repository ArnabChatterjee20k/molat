// TEMPORARY probe for issue #102; removed before the PR is merged.
import { docText, expect, openPlain, select, test } from "./fixtures.ts";

for (const variant of ["content-visibility-auto", "content-visibility-visible"]) {
  test(`probe (${variant}): Backspace, Enter, ArrowLeft, Delete`, async ({ page, inputMode: mode }) => {
    await openPlain(page, mode);
    await page.evaluate((v) => {
      const w = window as unknown as { probeLog: string[]; molat: any };
      if (v === "content-visibility-visible") {
        const style = document.createElement("style");
        style.textContent = ".molat-top { content-visibility: visible !important; }";
        document.head.append(style);
      }
      w.probeLog = [];
      const dom = () => {
        const s = document.getSelection();
        const n = s?.focusNode;
        const name = n ? (n.nodeType === 3 ? `#text"${n.textContent}"` : (n as Element).tagName) : "null";
        const blocks = [...document.querySelectorAll("[data-block-id]")].map((b) => `${b.getAttribute("data-block-id")}:${(b as any).checkVisibility?.({ contentVisibilityAuto: true })}`).join(",");
        return `${name}@${s?.focusOffset} view=${JSON.stringify(w.molat.view.selectionFromDOM())} visible=[${blocks}]`;
      };
      for (const t of ["keydown", "beforeinput", "keyup"])
        document.addEventListener(t, (e: any) => w.probeLog.push(`${performance.now().toFixed(1)} ${t} ${e.key ?? e.inputType ?? ""} dom=${dom()} model=${JSON.stringify(w.molat.controller.selection)}`), true);
      document.addEventListener("selectionchange", () => w.probeLog.push(`${performance.now().toFixed(1)} selectionchange dom=${dom()}`), true);
    }, variant);
    await select(page, ["p2", 0]);
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Delete");
    const text = await docText(page);
    if (text !== "onetwo") console.log(`FAIL ${variant} ${text.replace("\n", "|")}\n` + (await page.evaluate(() => (window as any).probeLog.join("\n"))));
    expect(text).toBe("onetwo");
  });
}
