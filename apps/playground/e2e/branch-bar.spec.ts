import { expect, test } from "./fixtures.ts";

test("with the keyboard only: text main refuses goes to a branch, and from there into a pull request", async ({ page, inputMode }) => {
  await page.goto(`/backends.html?backend=branches&input=${inputMode}`);
  const bar = page.locator("molat-branch-bar");
  const text = page.locator("molat-editor [data-block-id]").first();
  await expect(text).toHaveText("Start");
  await expect(bar).toContainText("main");
  await text.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" of mine");
  await expect(page.locator("#status")).toContainText("Start a branch to keep them");

  const start = page.getByRole("button", { name: "Start a branch" });
  await start.focus();
  await page.keyboard.press("Enter");
  const name = page.getByRole("textbox", { name: "Branch name" });
  await expect(name).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(name).toBeHidden();
  await expect(start).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(name).toHaveValue("ada/playground");
  await expect(name).toBeFocused();
  await page.keyboard.press("Enter");

  const propose = page.getByRole("button", { name: "Propose changes" });
  await expect(propose).toBeVisible();
  await expect(bar).toContainText("ada/playground");
  await expect(text).toHaveText("Start of mine");
  await propose.focus();
  await page.keyboard.press("Enter");
  const title = page.getByRole("textbox", { name: "Title" });
  await expect(title).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "Enter a title" })).toBeVisible();
  await expect(title).toBeFocused();
  await page.keyboard.type("Say whose start it is");
  await page.keyboard.press("Enter");
  const link = page.getByRole("link", { name: "Pull request #1" });
  await expect(link).toBeFocused();
  await expect(link).toHaveAttribute("href", "https://example.com/pull/1");
});

test("a branch with nothing new says there is nothing to propose, and fits a phone", async ({ page, inputMode }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(`/backends.html?backend=branches&input=${inputMode}`);
  await page.getByRole("button", { name: "Start a branch" }).click();
  await page.getByRole("textbox", { name: "Branch name" }).fill("my own text");
  await page.getByRole("button", { name: "Start branch" }).click();
  await expect(page.locator("molat-branch-bar")).toContainText("my-own-text");
  await page.getByRole("button", { name: "Propose changes" }).click();
  await page.getByRole("textbox", { name: "Title" }).fill("Nothing yet");
  await page.getByRole("button", { name: "Propose", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "There is nothing to propose" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
