import { readFileSync } from "node:fs";
import type { Block } from "@molat/engine";
import { expect, test, type Page } from "@playwright/test";

async function openDeck(page: Page, path = "/present.html"): Promise<void> {
  await page.goto(path);
  await page.waitForFunction(() => !!window.molatPresent);
}

async function present(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Present" }).click();
  await expect(slide(page)).toBeVisible();
}

const slide = (page: Page) => page.locator(".molat-slide");
const label = (page: Page) => slide(page).getAttribute("aria-label");
/** From here on, notes every animation and transition that starts on the slide, so one that is over before the test looks still counts. */
const recordAnimations = (page: Page) =>
  slide(page).evaluate((el) => {
    const started: string[] = [];
    el.addEventListener("animationstart", (event) => event.target === el && started.push((event as AnimationEvent).animationName));
    el.addEventListener("transitionrun", (event) => event.target === el && started.push("transition"));
    (window as unknown as { startedOnSlide: string[] }).startedOnSlide = started;
  });
/**
 * The animations started since the last call. The browser lists an animation as soon as it applies, and
 * reports its start one frame after it is ready to play, which is sometimes a frame later than usual.
 */
const animations = (page: Page) =>
  slide(page).evaluate(async (el) => {
    await Promise.allSettled(el.getAnimations().map((animation) => animation.ready));
    await new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn)));
    return (window as unknown as { startedOnSlide: string[] }).startedOnSlide.splice(0);
  });

test.beforeEach(async ({ page }) => {
  await openDeck(page);
});

test("Present opens the deck full screen on the first slide, at 16:9", async ({ page }) => {
  await present(page);
  await expect(slide(page)).toHaveAttribute("aria-roledescription", "slide");
  expect(await label(page)).toBe("Slide 1 of 5: Molat");
  await expect(page.locator(".molat-slide-body h1")).toHaveText("Molat");
  await expect(page.locator("molat-presentation").getByRole("status")).toHaveText("Slide 1 of 5: Molat");
  const box = (await page.locator(".molat-stage").boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.width / box.height).toBeCloseTo(16 / 9, 1);
  expect(box.width).toBeLessThanOrEqual(viewport.width + 1);
  expect(box.height).toBeLessThanOrEqual(viewport.height + 1);
});

test("keys move between slides instantly, with no animation", async ({ page }) => {
  await present(page);
  await recordAnimations(page);
  await page.keyboard.press("ArrowRight");
  expect(await label(page)).toBe("Slide 2 of 5: Plan");
  expect(await animations(page)).toEqual([]);
  await page.keyboard.press("Space");
  expect(await label(page)).toBe("Slide 3 of 5");
  await expect(page.locator(".molat-slide-body")).toHaveText("Questions?");
  await page.keyboard.press("PageUp");
  expect(await label(page)).toBe("Slide 2 of 5: Plan");
  await page.keyboard.press("End");
  expect(await label(page)).toBe("Slide 5 of 5: A long slide");
  await page.keyboard.press("Home");
  expect(await label(page)).toBe("Slide 1 of 5: Molat");
  await page.keyboard.press("3");
  await page.keyboard.press("Enter");
  expect(await label(page)).toBe("Slide 3 of 5");
  expect(await animations(page)).toEqual([]);
});

test("a click goes forward with a crossfade, and none with reduced motion", async ({ page }) => {
  await present(page);
  await recordAnimations(page);
  const box = (await page.locator(".molat-stage").boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.8, box.y + box.height / 2);
  expect(await label(page)).toBe("Slide 2 of 5: Plan");
  expect(await animations(page)).toEqual(["molat-slide-in"]);
  await page.mouse.click(box.x + box.width * 0.1, box.y + box.height / 2);
  expect(await label(page)).toBe("Slide 1 of 5: Molat");
  expect(await animations(page)).toEqual(["molat-slide-in"]);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.mouse.click(box.x + box.width * 0.8, box.y + box.height / 2);
  expect(await label(page)).toBe("Slide 2 of 5: Plan");
  expect(await animations(page)).toEqual([]);
});

test("the overview shows every slide and opens the one chosen", async ({ page }) => {
  await present(page);
  await page.keyboard.press("o");
  const items = page.locator("ui-listbox-item");
  await expect(items).toHaveCount(5);
  await expect(items.nth(0)).toHaveAttribute("aria-current", "true");
  await expect(slide(page)).toBeHidden();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await expect(slide(page)).toBeVisible();
  expect(await label(page)).toBe("Slide 3 of 5");
});

test("Escape closes the overview first, then the presentation, and focus goes back to Present", async ({ page }) => {
  await present(page);
  await page.keyboard.press("o");
  await expect(page.locator(".molat-overview")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".molat-overview")).toBeHidden();
  await expect(slide(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(slide(page)).toBeHidden();
  await expect(page.getByRole("button", { name: "Present" })).toBeFocused();
});

test("the URL names the slide by id, and a deep link opens it", async ({ page }) => {
  await present(page);
  await page.keyboard.press("ArrowRight");
  await expect(page).toHaveURL(/#slide=plan$/);
  await openDeck(page, "/present.html#slide=long");
  await expect(slide(page)).toBeVisible();
  expect(await label(page)).toBe("Slide 5 of 5: A long slide");
});

test("a collaborator's edit shows up live, and the deck stays on the same slide", async ({ page }) => {
  await present(page);
  await page.keyboard.press("ArrowRight");
  await page.evaluate(() => {
    const { editor } = window.molatPresent;
    editor.apply({
      ops: [{ type: "insert_block", parentId: null, index: 0, block: { id: "agenda", type: "heading", attrs: { level: 1 }, content: [{ text: "Agenda" }] } }],
      actor: { kind: "agent", id: "e2e" },
    });
    editor.apply({ ops: [{ type: "insert_inline", blockId: "plan", offset: 4, inlines: [{ text: " B" }] }], actor: { kind: "agent", id: "e2e" } });
  });
  expect(await label(page)).toBe("Slide 3 of 6: Plan B");
  await expect(page.locator(".molat-slide-body h1")).toHaveText("Plan B");
});

test("text that doesn't fit is scaled down to fit the slide", async ({ page }) => {
  await present(page);
  await page.keyboard.press("End");
  const fit = await page.locator(".molat-slide-body").evaluate((el) => Number(getComputedStyle(el).getPropertyValue("--molat-fit") || 1));
  expect(fit).toBeLessThan(1);
  const slideBox = (await slide(page).boundingBox())!;
  const lastLine = (await page.locator(".molat-slide-body p").last().boundingBox())!;
  expect(lastLine.y + lastLine.height).toBeLessThanOrEqual(slideBox.y + slideBox.height + 1);
});

test("scaled-down text still runs across the whole slide", async ({ page }) => {
  await page.evaluate(() => {
    const words = "Words that fill a line from one side of the slide to the other. ".repeat(12);
    window.molatPresent.editor.apply({
      ops: Array.from({ length: 6 }, (_, i) => ({ type: "insert_block" as const, parentId: null, index: i + 1, block: { id: `words-${i}`, type: "paragraph", content: [{ text: words }] } })),
      actor: { kind: "agent", id: "e2e" },
    });
  });
  await present(page);
  const body = page.locator(".molat-slide-body");
  const fit = await body.evaluate((el) => Number(getComputedStyle(el).getPropertyValue("--molat-fit") || 1));
  expect(fit).toBeLessThan(0.9);
  const slideBox = (await slide(page).boundingBox())!;
  const bodyBox = (await body.boundingBox())!;
  expect(bodyBox.width).toBeGreaterThan(slideBox.width * 0.8);
  expect(bodyBox.x + bodyBox.width).toBeLessThanOrEqual(slideBox.x + slideBox.width);
  expect(bodyBox.y + bodyBox.height).toBeLessThanOrEqual(slideBox.y + slideBox.height + 1);
  // The text is as large as fits: it leaves little of the slide's height empty.
  expect(bodyBox.height).toBeGreaterThan(slideBox.height * 0.7);
});

test("the dark theme sets the slide colours through CSS variables", async ({ page }) => {
  await openDeck(page, "/present.html?theme=dark");
  await present(page);
  const background = await slide(page).evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(background).toBe("rgb(20, 20, 23)");
});

test("a click then O and O again doesn't replay the crossfade", async ({ page }) => {
  await present(page);
  await recordAnimations(page);
  const box = (await page.locator(".molat-stage").boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.8, box.y + box.height / 2);
  expect(await label(page)).toBe("Slide 2 of 5: Plan");
  expect(await animations(page)).toEqual(["molat-slide-in"]);
  await page.keyboard.press("o");
  await expect(page.locator(".molat-overview")).toBeVisible();
  await page.keyboard.press("o");
  await expect(slide(page)).toBeVisible();
  expect(await animations(page)).toEqual([]);
});

test("an image that loads after the slide is shown is fitted again", async ({ page }) => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/late.svg", async (route) => {
    await released;
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="3000"><rect width="400" height="3000" fill="#888"/></svg>',
    });
  });
  await present(page);
  await page.keyboard.press("ArrowRight");
  await page.evaluate(() => {
    window.molatPresent.editor.apply({
      ops: [{ type: "insert_block", parentId: null, index: 4, block: { id: "late", type: "image", attrs: { src: "/late.svg", alt: "A tall picture" } } }],
      actor: { kind: "agent", id: "e2e" },
    });
  });
  const fit = () => page.locator(".molat-slide-body").evaluate((el) => Number(getComputedStyle(el).getPropertyValue("--molat-fit") || 1));
  expect(await fit()).toBeGreaterThan(0.99);
  release();
  await expect.poll(fit).toBeLessThan(0.95);
  const slideBox = (await slide(page).boundingBox())!;
  const image = (await page.getByAltText("A tall picture").boundingBox())!;
  expect(image.y + image.height).toBeLessThanOrEqual(slideBox.y + slideBox.height + 1);
  // Its box can be wider than the picture on a crowded slide; the picture isn't stretched to fill it.
  await expect(page.getByAltText("A tall picture")).toHaveCSS("object-fit", "contain");
});

test("Download PDF saves one page for each slide, and more for one too long to read on a page", async ({ page }) => {
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download PDF" }).click()]);
  expect(download.suggestedFilename()).toBe("deck.pdf");
  const bytes = readFileSync((await download.path())!);
  expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  // The demo deck has five slides; the last, with 30 lines, takes two pages.
  expect(bytes.toString("latin1").match(/\/Type \/Page[^s]/g)).toHaveLength(6);
});

test("Download PDF draws emoji with the device's emoji font, a picture for each different one", async ({ page }) => {
  const deckBytes = async () => {
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download PDF" }).click()]);
    return readFileSync((await download.path())!).toString("latin1");
  };
  expect(await deckBytes()).not.toContain("/Subtype /Type3");
  await page.evaluate(() => {
    window.molatPresent.editor.apply({
      ops: [{ type: "insert_block", parentId: null, index: 1, block: { id: "emoji", type: "paragraph", content: [{ text: "Launch 🚀, thumbs 👍🏽, again 🚀" }] } }],
      actor: { kind: "agent", id: "e2e" },
    });
  });
  const bytes = await deckBytes();
  expect(bytes).toContain("/Subtype /Type3");
  expect(bytes.match(/\/SMask /g)).toHaveLength(2);
});

test("Download PPTX saves one slide for each slide, with the speaker notes", async ({ page }) => {
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download PPTX" }).click()]);
  expect(download.suggestedFilename()).toBe("deck.pptx");
  const bytes = readFileSync((await download.path())!);
  expect(bytes.subarray(0, 2).toString("latin1")).toBe("PK");
  // Zip entry names are stored as plain text: the demo deck's five slides, the last over two, and notes pages.
  const names = new Set(bytes.toString("latin1").match(/ppt\/(?:slides|notesSlides)\/\w+\.xml/g));
  expect([...names].filter((name) => name.startsWith("ppt/slides/"))).toHaveLength(6);
  expect([...names].some((name) => name.startsWith("ppt/notesSlides/"))).toBe(true);
});

const chartSlide: Block[] = [
  { id: "chart-title", type: "heading", attrs: { level: 1 }, content: [{ text: "Sales" }] },
  ...Array.from({ length: 6 }, (_, i) => ({ id: `chart-line-${i}`, type: "paragraph", content: [{ text: `Point ${i + 1}` }] })),
  { id: "chart", type: "chart", attrs: { spec: { version: 1, type: "column", x: "Region", y: ["Sales"] }, csv: "Region,Sales\nNorth,120\nSouth,80\n" } },
];

test("a chart shows on its slide, inside the frame, and a click on it moves the deck, which keeps the keys", async ({ page }) => {
  await page.evaluate((json) => {
    const blocks = JSON.parse(json) as Block[];
    window.molatPresent.editor.apply({ ops: blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })), actor: { kind: "agent", id: "e2e" } });
  }, JSON.stringify(chartSlide));
  await present(page);
  await page.keyboard.press("Home");
  expect(await label(page)).toBe("Slide 1 of 6: Sales");
  const chart = page.locator(".molat-slide-body molat-chart");
  await expect(chart.locator("svg")).toBeVisible();
  const frame = (await slide(page).boundingBox())!;
  const box = (await chart.locator("svg").boundingBox())!;
  expect(box.height).toBeGreaterThan(frame.height * 0.25);
  expect(box.y + box.height).toBeLessThanOrEqual(frame.y + frame.height);
  await page.mouse.click(box.x + box.width * 0.6, box.y + box.height / 2);
  expect(await label(page)).toBe("Slide 2 of 6: Molat");
  await page.keyboard.press("ArrowRight");
  expect(await label(page)).toBe("Slide 3 of 6: Plan");
});

test("the audience sees commented text plain, and no button to edit a chart", async ({ page }) => {
  await page.evaluate((json) => {
    const [heading, ...rest] = JSON.parse(json) as Block[];
    const commented: Block = { id: "commented", type: "paragraph", content: [{ text: "Sales went up", marks: [{ type: "comment", attrs: { thread: "t1" } }] }] };
    const blocks = [heading!, commented, ...rest];
    window.molatPresent.editor.apply({ ops: blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })), actor: { kind: "agent", id: "e2e" } });
  }, JSON.stringify(chartSlide));
  await present(page);
  await page.keyboard.press("Home");
  const mark = page.locator('.molat-slide-body [data-mark="comment"]');
  await expect(mark).toHaveText("Sales went up");
  await expect(mark).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const chart = page.locator(".molat-slide-body molat-chart");
  await chart.hover();
  await expect(chart.getByRole("button", { name: "Edit chart" })).toBeHidden();
});

test("a slide with only a square picture shows it in the middle", async ({ page }) => {
  await present(page);
  await page.evaluate(() => {
    const src = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1200"><rect width="1200" height="1200" fill="#888"/></svg>')}`;
    window.molatPresent.editor.apply({
      ops: [
        { type: "insert_block", parentId: null, index: 0, block: { id: "square", type: "image", attrs: { src, alt: "A square", width: 1200, height: 1200 } } },
      ],
      actor: { kind: "agent", id: "e2e" },
    });
  });
  await page.keyboard.press("Home");
  await expect(page.locator(".molat-slide-media")).toBeVisible();
  await expect(page.getByAltText("A square")).toHaveCSS("object-position", "50% 50%");
});

test("a table with many short columns is whole on its slide", async ({ page }) => {
  await page.evaluate(() => {
    const row = (id: string, texts: readonly string[]) => ({ id, type: "table_row", children: texts.map((text, index) => ({ id: `${id}-${index}`, type: "table_cell", children: [{ id: `${id}-${index}-p`, type: "paragraph", content: [{ text }] }] })) });
    const table = { id: "short-columns", type: "table", children: [row("names", ["Q1", "Q2", "Q3", "Q4", "Year", "LAST"]), row("counts", ["1", "2", "3", "4", "10", "5"])] };
    window.molatPresent.editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: table }], actor: { kind: "agent", id: "e2e" } });
  });
  await present(page);
  const box = page.locator('.molat-slide-body [data-block-id="short-columns"]');
  await expect(box).toBeVisible();
  expect(await box.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
});
