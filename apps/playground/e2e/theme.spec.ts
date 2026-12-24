// One switch for every colour: the page's (or a wrapper's) `color-scheme`. The operating system's preference counts only where the page lets it.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const light = {
  toolbarText: "rgb(28, 28, 30)",
  menu: "rgb(255, 255, 255)",
  menuText: "rgb(28, 28, 30)",
  tooltip: "rgb(28, 28, 30)",
  panelText: "rgb(28, 28, 30)",
  comment: "rgba(255, 212, 0, 0.3)",
  insertion: "rgb(23, 111, 49)",
  chart: "rgb(255, 255, 255)",
  chartEdit: "rgb(255, 255, 255)",
};
const dark: typeof light = {
  toolbarText: "rgb(236, 236, 240)",
  menu: "rgb(31, 31, 35)",
  menuText: "rgb(236, 236, 240)",
  tooltip: "rgb(245, 245, 247)",
  panelText: "rgb(236, 236, 240)",
  comment: "rgba(255, 200, 0, 0.14)",
  insertion: "rgb(107, 221, 121)",
  chart: "rgb(25, 25, 25)",
  chartEdit: "rgb(18, 18, 18)",
};

/** Opens the demo with its own `color-scheme` declaration replaced by `declared` (null: none), a chart in Ana's document and her slash menu open. */
async function openDemo(page: Page, declared: string | null): Promise<void> {
  const declaration = /color-scheme:\s?light dark;/;
  await page.route(/\/(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const html = await response.text();
    expect(html).toMatch(declaration);
    await route.fulfill({ response, body: html.replace(declaration, declared === null ? "" : `color-scheme: ${declared};`) });
  });
  await page.goto("/");
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const caret = { blockId: "start", offset: 0 };
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: caret, head: caret } });
    editor.run("insertChart", { sample: true });
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: caret, head: caret } });
  });
  await expect(page.locator("#pane-a molat-chart svg").first()).toBeVisible();
  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  await expect(page.locator(".molat-slash-menu-content:visible")).toBeVisible();
}

/** The colours Ana's toolbar, slash menu, tooltip, comment panel, review marks and chart are painted in. */
function colours(page: Page): Promise<typeof light> {
  return page.evaluate(() => {
    const read = (element: Element, property: "color" | "backgroundColor" | "fill") => getComputedStyle(element)[property];
    const pane = document.querySelector("#pane-a")!.parentElement!;
    const marks = document.createElement("div");
    marks.className = "molat-view";
    marks.innerHTML = '<span data-mark="comment"><ins data-mark="insertion">a</ins></span>';
    pane.append(marks);
    const menu = [...pane.querySelectorAll(".molat-slash-menu-content")].find((element) => element.checkVisibility())!;
    const chart = pane.querySelector("molat-chart")!.shadowRoot!;
    const result = {
      toolbarText: read(pane.querySelector("molat-toolbar .molat-button")!, "color"),
      menu: read(menu, "backgroundColor"),
      menuText: read(menu, "color"),
      tooltip: read(pane.querySelector('molat-toolbar [data-slot="tooltip-content"]')!, "backgroundColor"),
      panelText: read(pane.querySelector("molat-comment-panel > *")!, "color"),
      comment: read(marks.querySelector("span")!, "backgroundColor"),
      insertion: read(marks.querySelector("ins")!, "color"),
      chart: read(chart.querySelector("svg > rect")!, "fill"),
      chartEdit: read(chart.querySelector("button.edit")!, "backgroundColor"),
    };
    marks.remove();
    return result;
  });
}

test("a page that declares no scheme is light throughout on a dark system", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openDemo(page, null);
  expect(await colours(page)).toEqual(light);
});

test("a page that declares dark is dark throughout on a light system", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await openDemo(page, "dark");
  expect(await colours(page)).toEqual(dark);
});

test("a page that declares both follows the system, also when it changes while the page is open", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await openDemo(page, "light dark");
  expect(await colours(page)).toEqual(light);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(() => colours(page)).toEqual(dark);
});

test("a dark section of a light page is dark throughout, its open menu included", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await openDemo(page, "light");
  await page.locator(".pane", { has: page.locator("#pane-a") }).evaluate((pane) => (pane as HTMLElement).style.setProperty("color-scheme", "dark"));
  await expect.poll(() => colours(page)).toEqual(dark);
  expect(await page.locator("#pane-b").evaluate((editor) => getComputedStyle(editor.parentElement!.querySelector("molat-toolbar .molat-button")!).color)).toBe(light.toolbarText);
});

for (const theme of ["light", "dark"] as const) {
  test(`a ${theme} slide's colours match the slide, whatever the page and the system use`, async ({ page }) => {
    const other = theme === "light" ? "dark" : "light";
    await page.emulateMedia({ colorScheme: other });
    await page.goto(`/present.html?theme=${theme}`);
    await page.waitForFunction(() => !!window.molatPresent);
    await page.evaluate((scheme) => document.documentElement.style.setProperty("color-scheme", scheme), other);
    await page.getByRole("button", { name: "Present" }).click();
    const insertion = await page.locator(".molat-slide-body").evaluate((body) => {
      const mark = document.createElement("ins");
      mark.style.color = "var(--molat-insertion-color)";
      body.append(mark);
      return getComputedStyle(mark).color;
    });
    expect(insertion).toBe((theme === "light" ? light : dark).insertion);
  });
}

test("the dots and swatches of a chart's tooltip follow the page's scheme", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await openDemo(page, "dark");
  const chart = page.locator("#pane-a molat-chart");
  await chart.locator(".stage").focus();
  for (const part of [".dot", ".swatch"]) {
    await expect(chart.locator(part).first()).toHaveCSS("background-color", "rgb(51, 140, 237)");
    await page.locator("html").evaluate((html) => html.style.setProperty("color-scheme", "light"));
    await expect(chart.locator(part).first()).toHaveCSS("background-color", "rgb(37, 125, 224)");
    await page.locator("html").evaluate((html) => html.style.removeProperty("color-scheme"));
  }
});

test("on a dark page a selected equation is outlined in the accent colour, and a menu opened after typing has no ring", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openDemo(page, "dark");
  await page.locator("#pane-a math").first().click();
  const accent = await page.locator("#pane-a").evaluate((editor) => {
    const probe = document.createElement("i");
    probe.style.color = "var(--molat-accent)";
    editor.append(probe);
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  });
  await expect(page.locator("#pane-a .molat-selected").first()).toHaveCSS("outline-color", accent);
  await page.keyboard.press("Escape");
  await page.locator("#pane-a").getByText("This is a callout").click();
  await page.keyboard.type("x");
  await page.locator("section.pane:has(#pane-a) molat-block-menu .molat-block-options-button, section.pane:has(#pane-a) molat-block-menu button:visible").first().click();
  const menu = page.locator("section.pane:has(#pane-a) molat-block-menu ui-menu-content");
  await expect(menu).toBeFocused();
  await expect(menu).toHaveCSS("outline-style", "none");
});
