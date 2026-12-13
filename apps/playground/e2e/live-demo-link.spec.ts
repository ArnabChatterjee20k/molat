import { expect, test } from "./fixtures.ts";

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Chrome is the only supported browser for now.");
});

test("the start page links to Molat Writer, and the link is reachable and activated from the keyboard", async ({ page }) => {
  await page.goto("/");
  const link = page.getByRole("link", { name: "Live demo: Molat Writer" });
  await expect(link).toBeVisible();
  // `npm run dev` serves the writer on its own port; a static build serves it at ../writer/.
  await expect(link).toHaveAttribute("href", /^https?:\/\/[^/]+:5198\/$/);

  // Tab reaches it, and focus is on the link (never on the page body).
  await page.locator("header a").first().focus();
  for (let presses = 0; presses < 4; presses++) {
    await page.keyboard.press("Tab");
    if (await link.evaluate((node) => node === document.activeElement)) break;
  }
  await expect(link).toBeFocused();
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
});
