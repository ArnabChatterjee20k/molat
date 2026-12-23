// Code blocks in the demo, in a real browser: colored as they are written, with a language set from the keyboard or the
// pointer, and the same for both people.
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

/** What is colored in a pane, as `kind text`, in the order it is written. */
const colored = (page: Page, pane: "a" | "b", blockId?: string): Promise<string[]> =>
  page.evaluate(
    ([pane, blockId]) => {
      const root = document.querySelector(`#pane-${pane} ${blockId ? `[data-block-id="${blockId}"]` : "pre"}`)!;
      const parts: { from: Range; text: string }[] = [];
      for (const [name, highlight] of CSS.highlights)
        for (const one of highlight) {
          if (!name.startsWith("molat-code-") || !root.contains(one.startContainer)) continue;
          const range = document.createRange();
          range.setStart(one.startContainer, one.startOffset);
          range.setEnd(one.endContainer, one.endOffset);
          parts.push({ from: range, text: `${name.replace("molat-code-", "")} ${range.toString()}` });
        }
      return parts.sort((a, b) => a.from.compareBoundaryPoints(Range.START_TO_START, b.from)).map(({ text }) => text);
    },
    [pane, blockId] as const,
  );

const firstCode = (page: Page, pane: "a" | "b"): Promise<{ language: unknown; text: string }> =>
  page.evaluate((pane) => {
    const block = window.molatDemo[pane].doc.blocks.find((one: Block) => one.type === "code_block")!;
    return { language: block.attrs?.language ?? null, text: (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("") };
  }, pane);

const optionsIn = (page: Page) => page.locator("section.pane:has(#pane-a)").getByRole("button", { name: /^Code language/ });

test.beforeEach(async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

async function startCode(page: Page): Promise<void> {
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    const end = { blockId: "start", offset: 20 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: end, head: end } });
  });
  await page.keyboard.press("Enter");
  await page.keyboard.type("/code");
  await page.keyboard.press("Enter");
}

test("written with the keyboard: slash menu, language, and undone in one step", async ({ page }) => {
  await startCode(page);
  await page.keyboard.type("const a = 'b'");
  await expect.poll(() => firstCode(page, "b")).toEqual({ language: null, text: "const a = 'b'" });
  expect(await colored(page, "a")).toEqual([]);

  await page.keyboard.press("Alt+F10");
  const search = page.getByRole("combobox", { name: "Search languages" });
  await expect(search).toBeFocused();
  await expect(page.getByRole("option", { name: "Plain text" })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.type("js");
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  for (const pane of ["a", "b"] as const) await expect.poll(() => colored(page, pane)).toEqual(["keyword const", "string 'b'"]);

  // Typing goes on where it was, and each key has its color by the time it is on screen.
  await page.keyboard.type("; //");
  expect(await colored(page, "a")).toEqual(["keyword const", "string 'b'", "comment //"]);
  await expect.poll(() => firstCode(page, "b")).toEqual({ language: "javascript", text: "const a = 'b'; //" });

  for (let i = 0; i < 2; i++) await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => firstCode(page, "b")).toEqual({ language: null, text: "const a = 'b'" });
  for (const pane of ["a", "b"] as const) await expect.poll(() => colored(page, pane)).toEqual([]);
});

test("set with the pointer, and not offered while read-only", async ({ page }) => {
  await page.locator("#pane-a [data-block-id=code]").click();
  const button = optionsIn(page);
  await expect(button).toHaveText("TypeScript");
  await button.click();
  // The list opens at the language the block has, far down it.
  await expect(page.getByRole("option", { name: "TypeScript" })).toBeInViewport();
  await page.getByRole("option", { name: "Python" }).click();
  await expect(button).toHaveText("Python");
  await expect(page.locator("#pane-b [data-block-id=code] code")).toHaveAttribute("data-language", "python");
  await expect(page.locator("#pane-a")).toHaveJSProperty("readOnly", false);
  await button.click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("option", { name: "Python" })).toBeHidden();
  await page.evaluate(() => void ((document.getElementById("pane-a") as HTMLElement & { readOnly: boolean }).readOnly = true));
  await expect(button).toBeHidden();
  await expect.poll(() => colored(page, "a", "code").then((parts) => parts.length)).toBeGreaterThan(3);
});

test("keeps its colors while an input method composes", async ({ page }) => {
  await startCode(page);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const block = editor.doc.blocks.find((one) => one.type === "code_block")!;
    editor.run("setBlockType", { type: "code_block", attrs: { language: "javascript" }, blockId: block.id });
  });
  await page.keyboard.type("''; let a");
  for (let i = 0; i < 8; i++) await page.keyboard.press("ArrowLeft");
  await expect.poll(() => colored(page, "a")).toEqual(["string ''", "keyword let"]);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "にほ", selectionStart: 2, selectionEnd: 2 });
  await expect.poll(() => colored(page, "a").then((parts) => parts.join("|").replaceAll("|string ", ""))).toBe("string 'にほ'|keyword let");
  await cdp.send("Input.insertText", { text: "日本" });
  await expect.poll(() => colored(page, "a")).toEqual(["string '日本'", "keyword let"]);
});

test("in long code, colors only what is near the screen, and follows scrolling", async ({ page }) => {
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const lines = Array.from({ length: 3000 }, (_, i) => (i % 7 === 0 ? "" : `const v${i} = ${i}`)).join("\n");
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: { id: "long", type: "code_block", attrs: { language: "js" }, content: [{ text: lines }] } }], actor: editor.actor });
  });
  const counted = () => colored(page, "a", "long").then((parts) => ({ first: Number(parts[1]?.slice(9)), last: Number(parts.at(-1)?.slice(9)) }));
  await expect.poll(() => counted().then(({ first }) => first)).toBe(1);
  expect((await counted()).last).toBeLessThan(400);
  const height = await page.evaluate(() => {
    const block = document.querySelector<HTMLElement>("#pane-a [data-block-id=long]")!;
    window.scrollTo(0, block.getBoundingClientRect().top + window.scrollY + block.offsetHeight / 2);
    return block.offsetHeight / 3000;
  });
  const screenful = Math.ceil(page.viewportSize()!.height / height);
  await expect.poll(() => counted().then(({ first, last }) => first < 1500 && first > 1500 - 3 * screenful && last > 1500 + screenful && last < 1500 + 4 * screenful)).toBe(true);

  // Out of sight and back at another place, without a scroll in between.
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    editor.apply({ ops: Array.from({ length: 120 }, (_, i) => ({ type: "insert_block" as const, parentId: null, index: 1, block: { id: `after${i}`, type: "paragraph", content: [{ text: "x" }] } })), actor: editor.actor });
    window.scrollTo(0, document.documentElement.scrollHeight);
  });
  await expect.poll(() => colored(page, "a", "long")).toEqual([]);
  await page.evaluate(() => {
    const block = document.querySelector<HTMLElement>("#pane-a [data-block-id=long]")!;
    window.scrollTo(0, block.getBoundingClientRect().top + window.scrollY + block.offsetHeight / 4);
  });
  await expect.poll(() => counted().then(({ first, last }) => first < 750 && last > 750)).toBe(true);
});

test("is easy to read in light and dark", async ({ page }) => {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const contrasts = await page.evaluate(() => {
      const code = document.querySelector("#pane-a [data-block-id=code] code")!;
      const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      const paint = (color: string) => {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
      };
      const luminance = () => {
        const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const around: Element[] = [];
      for (let el: Element | null = code; el; el = el.parentElement) around.unshift(el);
      return ["comment", "keyword", "string", "constant", "function", "type", "property"].map((kind) => {
        for (const el of around) paint(getComputedStyle(el).backgroundColor);
        const paper = luminance();
        paint(getComputedStyle(code, `::highlight(molat-code-${kind})`).color);
        const ink = luminance();
        return (Math.max(ink, paper) + 0.05) / (Math.min(ink, paper) + 0.05);
      });
    });
    for (const contrast of contrasts) expect(contrast, colorScheme).toBeGreaterThanOrEqual(4.5);
    expect(new Set(contrasts).size).toBeGreaterThan(1);
  }
});

test("the language button covers none of the code, on a phone too", async ({ page }) => {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator("#pane-a [data-block-id=code]").click();
    const button = optionsIn(page);
    await expect(button).toBeVisible();
    await expect
      .poll(async () => {
        const [inner, code] = [await button.boundingBox(), await page.locator("#pane-a [data-block-id=code] code").boundingBox()];
        return inner!.y + inner!.height <= code!.y + 1 && inner!.x + inner!.width <= width;
      })
      .toBe(true);
  }
});
