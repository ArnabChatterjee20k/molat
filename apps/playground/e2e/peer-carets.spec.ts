// The other people's carets in <molat-editor>: in the right place, on the right text, and out of the way.
import type { EditorPeer, MolatEditor } from "@molat/elements";
import type { Doc, Point, Selection } from "@molat/engine";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const caretAt = (blockId: string, offset: number): Point => ({ blockId, offset });
const ben = (caret: Point | null, selection: Selection | null = null): EditorPeer => ({ peerId: "ben", name: "Ben", color: "#1971c2", caret, selection });
const paragraph = (id: string, text: string) => ({ id, type: "paragraph", content: text ? [{ text }] : [] });

/** An editor of its own at the top of the page, on `doc`, with these people in it. */
async function openWith(page: Page, inputMode: string, doc: Doc, peers: readonly EditorPeer[], style = ""): Promise<Locator> {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate(
    ([doc, peers, style, input]) => {
      const editor = document.createElement("molat-editor");
      editor.id = "own";
      editor.style.cssText = `margin: 40px; background: Canvas; ${style}`;
      editor.viewOptions = { input };
      editor.value = doc;
      editor.peers = peers;
      document.body.prepend(editor);
    },
    [JSON.stringify(doc), peers, style, inputMode as "auto"] as const,
  );
  return page.locator("#own");
}

const setPeers = (editor: Locator, peers: readonly EditorPeer[]) => editor.evaluate((element, peers) => void ((element as MolatEditor).peers = peers), peers);

/** How far the drawn caret is from the place of `point` in the text; null while none is drawn. */
function distanceFrom(editor: Locator, point: Point): Promise<number | null> {
  return editor.evaluate((element, point) => {
    const caret = element.querySelector(".molat-peer:not([data-away])")?.getBoundingClientRect();
    if (!caret) return null;
    const { node, offset } = (element as MolatEditor).view!.domFromPoint(point)!;
    const range = document.createRange();
    range.setStart(node, offset);
    const text = [...range.getClientRects()].at(-1)!;
    return Math.max(Math.abs(caret.left - text.left), Math.abs(caret.top - text.top), Math.abs(caret.height - text.height));
  }, point);
}

const expectCaretAt = (editor: Locator, point: Point) => expect.poll(() => distanceFrom(editor, point)).toBeLessThanOrEqual(1);
const expectNoCaret = (editor: Locator) => expect(editor.locator(".molat-peer:not([data-away])")).toHaveCount(0);
/** The text tinted as someone else's selection. */
const tintedText = (page: Page) => page.evaluate(() => [...CSS.highlights].filter(([name]) => name.startsWith("molat-peer-")).flatMap(([, ranges]) => [...ranges].map(String)));

test("the demo's two people see each other's caret, name and selection, and none while one is offline", async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  const [ana, benPane] = [page.locator("#pane-a"), page.locator("#pane-b")];
  await expectNoCaret(ana);

  await benPane.locator('[data-block-id="start"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type("Hello");
  await expect(ana.locator('[data-block-id="start"]')).toHaveText("Start writing here: Hello");
  await expectCaretAt(ana, caretAt("start", 25));
  await expect(ana.locator(".molat-peer-name")).toHaveAttribute("data-name", "Ben");
  await expect(ana.locator(".molat-peer")).toHaveAttribute("data-named");
  await expectNoCaret(benPane);

  await page.keyboard.press("Shift+Home");
  await expect.poll(() => tintedText(page)).toEqual(["Start writing here: Hello"]);
  await page.keyboard.press("End");
  await expect.poll(() => tintedText(page)).toEqual([]);

  // Ana writes in front of Ben: he stays on his text.
  await ana.locator('[data-block-id="start"]').click();
  await page.keyboard.press("Home");
  await page.keyboard.type("Hi! ");
  await expectCaretAt(ana, caretAt("start", 29));
  await expectCaretAt(benPane, caretAt("start", 4));

  await page.getByRole("button", { name: "Go offline" }).click();
  await expectNoCaret(ana);
  await expectNoCaret(benPane);
  await page.getByRole("button", { name: "Go online" }).click();
  await expectCaretAt(ana, caretAt("start", 29));
  await expectCaretAt(benPane, caretAt("start", 4));
});

test("the name goes away after a while, and comes back when they move or under the mouse", async ({ page, inputMode }) => {
  const editor = await openWith(page, inputMode, { blocks: [paragraph("one", "First line"), paragraph("two", "Second line")] }, [ben(caretAt("two", 6))]);
  const [peer, name] = [editor.locator(".molat-peer"), editor.locator(".molat-peer-name")];
  await expectCaretAt(editor, caretAt("two", 6));
  await expect(name).toHaveCSS("opacity", "1");
  await expect(name).toHaveCSS("opacity", "0", { timeout: 4000 });
  // Set again where they are, by a page that re-renders: nobody moved.
  await setPeers(editor, [ben(caretAt("two", 6))]);
  await page.waitForTimeout(100);
  await expect(peer).not.toHaveAttribute("data-named");
  const box = (await peer.boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + 5);
  await expect(name).toHaveCSS("opacity", "1");
  await expect(name).toHaveCSS("opacity", "0", { timeout: 4000 });
  await setPeers(editor, [ben(caretAt("two", 8))]);
  await expect(name).toHaveCSS("opacity", "1");
  await expectCaretAt(editor, caretAt("two", 8));
  await setPeers(editor, []);
  await expect(editor.locator(".molat-peers")).toHaveCount(0);
});

test("a caret keeps its place through my typing, a wrapped line, a narrower window and removed text", async ({ page, inputMode }) => {
  const long = "Some words that go on for long enough to need more than one line in this narrow box. ".repeat(4);
  const editor = await openWith(page, inputMode, { blocks: [paragraph("one", "First"), paragraph("two", long), paragraph("three", "Last")] }, [ben(caretAt("two", 200))]);
  await expectCaretAt(editor, caretAt("two", 200));
  await editor.locator('[data-block-id="one"]').click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("A new paragraph");
  await expectCaretAt(editor, caretAt("two", 200));
  await editor.locator('[data-block-id="two"]').click({ position: { x: 1, y: 5 } });
  await page.keyboard.press("Home");
  await page.keyboard.type("New: ");
  await expectCaretAt(editor, caretAt("two", 205));
  await page.setViewportSize({ width: 390, height: 844 });
  await expectCaretAt(editor, caretAt("two", 205));
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  await editor.evaluate((element) => {
    const { controller } = element as MolatEditor;
    controller!.apply({ ops: [{ type: "remove_block", blockId: "two" }], actor: controller!.actor });
  });
  await expectNoCaret(editor);
});

test("in empty, broken and code lines the caret is one line tall and on the right line", async ({ page, inputMode }) => {
  const doc: Doc = { blocks: [paragraph("empty", ""), { id: "code", type: "code_block", content: [{ text: "one\n\ntwo" }] }] };
  const editor = await openWith(page, inputMode, doc, [ben(caretAt("empty", 0))]);
  const box = () => editor.locator(".molat-peer:not([data-away])").boundingBox();
  const lineOf = (id: string) => editor.locator(`[data-block-id="${id}"]`).boundingBox();
  await expect.poll(async () => (await box())?.height).toBeGreaterThan(12);
  const empty = (await lineOf("empty"))!;
  expect(Math.abs((await box())!.y - empty.y)).toBeLessThanOrEqual(4);
  expect((await box())!.height).toBeLessThanOrEqual(empty.height + 1);

  const tops: number[] = [];
  for (const offset of [0, 4, 5]) {
    await setPeers(editor, [ben(caretAt("code", offset))]);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const at = (await box())!;
    expect(at.height).toBeLessThan(30);
    tops.push(at.y);
  }
  const [first, second, third] = tops as [number, number, number];
  const line = second - first;
  expect(line).toBeGreaterThan(10);
  expect(Math.abs(third - second - line)).toBeLessThanOrEqual(2);
});

const cell = (id: string, text: string) => ({ id, type: "table_cell", children: [paragraph(`${id}-text`, text)] });
const wideTable: Doc = {
  blocks: [
    {
      id: "table",
      type: "table",
      children: [
        ...Array.from({ length: 8 }, (_, i) => ({ id: `column-${i}`, type: "table_column", attrs: { width: 200 } })),
        ...["r", "s"].map((row) => ({ id: row, type: "table_row", children: Array.from({ length: 8 }, (_, i) => cell(`${row}${i}`, `Unbreakable_${row}${i}`)) })),
      ],
    },
  ],
};

test("in a table: the caret goes with its cell, hides when that is scrolled out, and selected cells are tinted", async ({ page, inputMode }) => {
  const editor = await openWith(page, inputMode, wideTable, [ben(caretAt("r1-text", 4))], "width: 300px");
  const scrollTo = (left: number) => editor.locator(".molat-table").evaluate((table, left) => void (table.scrollLeft = left), left);
  await expectCaretAt(editor, caretAt("r1-text", 4));
  await scrollTo(40);
  await expectCaretAt(editor, caretAt("r1-text", 4));
  await scrollTo(300);
  await expectNoCaret(editor);
  await scrollTo(0);
  await expectCaretAt(editor, caretAt("r1-text", 4));

  await setPeers(editor, [ben(null, { kind: "blocks", blockIds: ["r0", "r1", "s0", "s1"] })]);
  await expect(editor.locator(".molat-peer-tint")).toHaveCount(4);
  const tint = (await editor.locator(".molat-peer-tint").nth(3).boundingBox())!;
  const s1 = (await editor.locator('[data-block-id="s1"]').boundingBox())!;
  for (const side of ["x", "y", "width", "height"] as const) expect(Math.abs(tint[side] - s1[side])).toBeLessThanOrEqual(1);
});

test("in a text box that scrolls, the caret follows and hides at its edge", async ({ page, inputMode }) => {
  const doc = { blocks: Array.from({ length: 40 }, (_, i) => paragraph(`p${i}`, `Paragraph ${i}`)) };
  const editor = await openWith(page, inputMode, doc, [ben(caretAt("p2", 3))]);
  const scrollTo = (top: number) => editor.locator(".molat-editor-surface").evaluate((box, top) => {
    box.style.cssText = "height: 200px; overflow-y: auto";
    box.scrollTop = top;
  }, top);
  await scrollTo(30);
  await expectCaretAt(editor, caretAt("p2", 3));
  await scrollTo(400);
  await expectNoCaret(editor);
});

test("in a long document, someone far away draws nothing until I scroll there", async ({ page, inputMode }) => {
  const count = 5000;
  const doc = { blocks: Array.from({ length: count }, (_, i) => paragraph(`p${i}`, `Paragraph ${i}`)) };
  const far = caretAt("p2500", 5);
  const editor = await openWith(page, inputMode, doc, [ben(far, { kind: "text", anchor: caretAt("p1", 0), head: far })]);
  const isDrawn = () => editor.locator('[data-block-id="p2500"]').count();
  await expect.poll(async () => (await tintedText(page)).join("").startsWith("Paragraph 1")).toBe(true);
  expect(await isDrawn()).toBe(0);
  await expectNoCaret(editor);
  await page.keyboard.press("Home");

  // Estimated heights settle as blocks are drawn, so it takes a few steps to get there.
  await expect(async () => {
    await editor.evaluate((element) => {
      const drawn = element.querySelector('[data-block-id="p2500"]');
      if (drawn) return drawn.scrollIntoView({ block: "center" });
      const box = element.getBoundingClientRect();
      window.scrollTo(0, window.scrollY + box.top + box.height / 2);
    });
    expect(await isDrawn()).toBe(1);
  }).toPass();
  await expectCaretAt(editor, far);
  await expect(editor.locator(".molat-peer")).toBeInViewport();
});

test("names and colours are other people's text: shown as text, and never copied", async ({ page, context, inputMode }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const peers: EditorPeer[] = [
    { peerId: "a", name: "<img src=x onerror=alert(1)>", color: "red; background: url(https://example.com/x)", caret: caretAt("one", 2) },
    { peerId: "b", name: `  ${"long ".repeat(500)}\n`, color: "rgb(200 30 30)", caret: caretAt("one", 4) },
  ];
  const editor = await openWith(page, inputMode, { blocks: [paragraph("one", "Only this text")] }, peers);
  const names = editor.locator(".molat-peer-name");
  await expect(names).toHaveCount(2);
  await expect(names.first()).toHaveAttribute("data-name", "<img src=x onerror=alert(1)>");
  expect((await names.last().getAttribute("data-name"))!.length).toBeLessThanOrEqual(40);
  await expect(editor.locator("img")).toHaveCount(0);
  expect(await editor.locator(".molat-peer").evaluateAll((all) => all.map((peer) => (peer as HTMLElement).style.getPropertyValue("--molat-peer-color")))).toEqual(["gray", "rgb(200 30 30)"]);
  await editor.locator('[data-block-id="one"]').click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+c");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Only this text");
});

test("a colour that is taken from elsewhere, or shows nothing, is drawn grey", async ({ page, inputMode }) => {
  const colors = ["inherit", "unset", "var(--missing)", "v\\61r(--missing)", "transparent", "#c81e1e", "oklch(60% 0.2 30)"];
  const peers = colors.map((color, index) => ({ peerId: String(index), name: "Ben", color, caret: caretAt("one", index) }));
  const editor = await openWith(page, inputMode, { blocks: [paragraph("one", "Only this text")] }, peers);
  await expect(editor.locator(".molat-peer")).toHaveCount(colors.length);
  expect(await editor.locator(".molat-peer").evaluateAll((all) => all.map((peer) => (peer as HTMLElement).style.getPropertyValue("--molat-peer-color")))).toEqual([...Array(5).fill("gray"), ...colors.slice(5)]);
});

test("a selection stays tinted when the page moves the editor", async ({ page, inputMode }) => {
  const selected: Selection = { kind: "text", anchor: caretAt("one", 0), head: caretAt("one", 5) };
  const editor = await openWith(page, inputMode, { blocks: [paragraph("one", "First line")] }, [ben(caretAt("one", 5), selected)]);
  await expectCaretAt(editor, caretAt("one", 5));
  const tint = () => editor.locator(".molat-peers style").evaluate((style: HTMLStyleElement) => [...style.sheet!.cssRules].map((rule) => (rule as CSSStyleRule).style.backgroundColor));
  const before = await tint();
  expect(before).toHaveLength(1);
  await editor.evaluate((element) => document.body.append(element));
  await expect.poll(tint).toEqual(before);
  await expectCaretAt(editor, caretAt("one", 5));
});
