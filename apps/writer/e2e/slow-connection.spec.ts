// The page on a slow connection: its text and buttons are there seconds before its script.
import type { Page } from "@playwright/test";
import { expect, test, waitUntilIdle, type InputModeOption } from "./fixtures.ts";

const surface = (page: Page) => page.locator(".molat-editor-surface");

/** Opens the page with its script held back. Call the result to let it through. */
async function openWithoutScript(page: Page, inputMode: InputModeOption["inputMode"]): Promise<() => Promise<void>> {
  let letThrough = (): void => {};
  const isLetThrough = new Promise<void>((resolve) => (letThrough = resolve));
  await page.route(/_app\/index-[^/]*\.js/, async (route) => (await isLetThrough, await route.continue()));
  await page.goto(`/?input=${inputMode}&stubDelay=0`, { waitUntil: "commit" });
  await expect(page.locator("#loading")).toBeVisible();
  return async () => {
    letThrough();
    await page.waitForFunction(() => !!window.molatWriter);
  };
}

for (const press of ["the button", "Ctrl+Enter"]) {
  test(`Draft pressed with ${press} before the script is there drafts from the person's brief once it is`, async ({ page, inputMode }) => {
    const letThrough = await openWithoutScript(page, inputMode);
    await page.locator("#brief").fill("A note about tea");
    if (press === "Ctrl+Enter") await page.keyboard.press("ControlOrMeta+Enter");
    else await page.getByRole("button", { name: "Draft", exact: true }).click();
    await expect(page.locator("#loading")).toHaveText("Loading the editor… What you pressed starts as soon as it is here.");
    await letThrough();
    await waitUntilIdle(page);
    await expect(surface(page).getByRole("heading", { name: "How it works" })).toBeVisible();
    await expect(page.locator("#loading")).toBeHidden();
    await expect(page.locator("#brief")).toHaveValue("A note about tea");
  });
}

test("Try it, pressed three times before the script is there, drafts once", async ({ page, inputMode }) => {
  const letThrough = await openWithoutScript(page, inputMode);
  for (let press = 0; press < 3; press++) await page.getByRole("button", { name: "Try it with the demo model" }).click();
  await letThrough();
  await waitUntilIdle(page);
  await expect(surface(page).getByRole("heading", { name: "How it works" })).toHaveCount(1);
});

test("a key given before the script is there is used, and isn't lost to a new load of the page", async ({ page, inputMode }) => {
  const letThrough = await openWithoutScript(page, inputMode);
  const address = page.url();
  await page.getByText("Model", { exact: true }).click();
  await page.locator("#key").fill("test-key");
  await page.keyboard.press("Enter");
  await letThrough();
  await expect(page.locator("#key-state")).toHaveText("Key set for this tab. It is kept in memory only.");
  await expect(page.locator("#key")).toHaveValue("");
  expect(page.url()).toBe(address);
});

test("what needs the text shows only once there is one, and nothing is pressed again later", async ({ page, inputMode }) => {
  const letThrough = await openWithoutScript(page, inputMode);
  for (const name of ["Rewrite", "Export…", "Check", "Start over"]) await expect(page.getByRole("button", { name, exact: true })).toBeHidden();
  await expect(page.getByText("Download Markdown")).toBeHidden();
  await letThrough();
  for (const name of ["Rewrite", "Export…", "Check", "Start over"]) await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
  await expect(surface(page).locator('[data-block-id="notes"]')).toHaveText("My notes:");
  expect(await page.evaluate(() => window.molatWriter.isBusy())).toBe(false);
});

test("when the script can't be loaded the page says so", async ({ page, inputMode }) => {
  await page.route(/_app\/index-[^/]*\.js/, (route) => route.abort());
  await page.goto(`/?input=${inputMode}`);
  const failed = "The editor couldn't be loaded. Check your connection, then reload the page.";
  await expect(page.locator("#loading")).toHaveText(failed);
  await page.getByRole("button", { name: "Draft", exact: true }).click();
  await expect(page.locator("#loading")).toHaveText(failed);
});
