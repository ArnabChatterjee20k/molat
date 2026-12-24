// The page on a slow connection: its text and buttons are there seconds before its script.
import type { Page } from "@playwright/test";
import { expect, test, waitUntilIdle, type InputModeOption } from "./fixtures.ts";

const kept = "Loading the editor… What you pressed starts as soon as it is here.";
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
    await expect(page.locator("#loading")).toHaveText(kept);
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

test("writing on, or choosing something else, after an early press takes it back", async ({ page, inputMode }) => {
  const letThrough = await openWithoutScript(page, inputMode);
  const loading = page.locator("#loading");
  const press = () => page.getByRole("button", { name: "Draft", exact: true }).click();
  for (const goOn of [
    () => page.locator("#brief").pressSequentially("More"),
    () => page.getByRole("radio", { name: "An outline" }).check(),
    () => page.getByText("Model", { exact: true }).click(),
    () => page.locator("#outline").click(),
    () => page.keyboard.press("Shift+Tab"),
  ]) {
    await press();
    await expect(loading).toHaveText(kept);
    await goOn();
    await expect(loading).toHaveText("Loading the editor…");
  }
  await letThrough();
  await expect(page.locator("#outline")).toBeVisible();
  expect(await page.evaluate(() => [window.molatWriter.isBusy(), window.molatWriter.changes.length])).toEqual([false, 0]);
});

test("of two early presses only the last counts, but a key given before Draft is used for it", async ({ page, inputMode }) => {
  const letThrough = await openWithoutScript(page, inputMode);
  const presses = () => page.evaluate(() => [...window.earlyPresses]);
  await page.getByRole("button", { name: "Draft", exact: true }).click();
  await page.getByRole("button", { name: "Add a key" }).click();
  expect(await presses()).toEqual(["add-key"]);
  await page.getByText("Model", { exact: true }).click();
  await page.locator("#key").fill("test-key");
  await page.getByRole("button", { name: "Use key" }).click();
  await page.getByRole("button", { name: "Try it with the demo model" }).click();
  expect(await presses()).toEqual(["key-use", "try-it"]);
  await letThrough();
  await expect(page.locator("#key-state")).toHaveText("Key set for this tab. It is kept in memory only.");
  await waitUntilIdle(page);
  await expect(surface(page).getByRole("heading", { name: "How it works" })).toHaveCount(1);
});

test("after ten seconds the page says it is still loading, and a press is still kept", async ({ page, inputMode }) => {
  await page.clock.install();
  const letThrough = await openWithoutScript(page, inputMode);
  await page.getByRole("button", { name: "Draft", exact: true }).click();
  await page.clock.fastForward(10_000);
  await expect(page.locator("#loading")).toHaveText("Still loading the editor… What you pressed starts as soon as it is here.");
  await page.clock.resume();
  await letThrough();
  await waitUntilIdle(page);
  await expect(surface(page).getByRole("heading", { name: "How it works" })).toBeVisible();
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

/** Answers for every provider with an error, and gives the hosts that were asked. */
async function askedHosts(page: Page): Promise<string[]> {
  const hosts: string[] = [];
  await page.route(/^https:/, (route) => {
    hosts.push(new URL(route.request().url()).host);
    return route.fulfill({ status: 401, json: {} });
  });
  return hosts;
}

for (const [provider, host] of [["openai", "api.openai.com"], [null, "api.anthropic.com"]] as const) {
  test(`an early key with ${provider ?? "no provider"} chosen, then Draft, goes only to the provider shown`, async ({ page, inputMode }) => {
    const hosts = await askedHosts(page);
    const letThrough = await openWithoutScript(page, inputMode);
    await page.getByText("Model", { exact: true }).click();
    if (provider) await page.locator("#provider").selectOption(provider);
    await expect(page.locator("#provider")).toHaveValue(provider ?? "anthropic");
    await page.locator("#key").fill("test-key");
    await page.getByRole("button", { name: "Use key" }).click();
    await page.getByRole("button", { name: "Draft", exact: true }).click();
    await letThrough();
    await expect(page.locator("#status")).toContainText("HTTP 401");
    expect([...new Set(hosts)]).toEqual([host]);
    await expect(page.locator("#model-badge")).toHaveText(`${provider ?? "anthropic"} (your key)`);
  });
}

test("another provider chosen after an early Use key takes the key back", async ({ page, inputMode }) => {
  const hosts = await askedHosts(page);
  const letThrough = await openWithoutScript(page, inputMode);
  await page.getByText("Model", { exact: true }).click();
  await page.locator("#key").fill("test-key");
  await page.getByRole("button", { name: "Use key" }).click();
  await page.locator("#provider").selectOption("gemini");
  await page.getByRole("button", { name: "Draft", exact: true }).click();
  await letThrough();
  await waitUntilIdle(page);
  await expect(page.locator("#model-badge")).toHaveText("Demo model");
  expect(hosts).toEqual([]);
});

test("an early Draft from an outline has the outline typed in the field shown", async ({ page, inputMode }) => {
  const letThrough = await openWithoutScript(page, inputMode);
  await page.getByRole("radio", { name: "An outline" }).check();
  await expect(page.locator("#brief")).toBeHidden();
  await page.locator("#outline").fill("- Kettles\n- Teapots");
  await page.keyboard.press("ControlOrMeta+Enter");
  await letThrough();
  await waitUntilIdle(page);
  await expect(surface(page).getByRole("heading", { name: "Teapots" })).toBeVisible();
});

test("with a document chosen there is no Draft to press early", async ({ page, inputMode }) => {
  const letThrough = await openWithoutScript(page, inputMode);
  await page.getByRole("radio", { name: "A document you have" }).check();
  await expect(page.getByRole("button", { name: "Draft", exact: true })).toBeHidden();
  await expect(page.getByRole("button", { name: "Choose a file…" }).first()).toBeVisible();
  await letThrough();
  await expect(page.getByRole("button", { name: "Draft", exact: true })).toBeHidden();
});

test("Add a key, then a click into the brief: the focus stays in the brief", async ({ page, inputMode }) => {
  const letThrough = await openWithoutScript(page, inputMode);
  await page.getByRole("button", { name: "Add a key" }).click();
  await page.locator("#brief").click();
  await letThrough();
  await expect(page.locator("#brief")).toBeFocused();
  await expect(page.locator("#key")).toBeHidden();
});

test("scrolling on after an early press takes it back, and the page stays where it is", async ({ page, inputMode }) => {
  await page.setViewportSize({ width: 390, height: 500 });
  const letThrough = await openWithoutScript(page, inputMode);
  await page.getByRole("button", { name: "Draft", exact: true }).click();
  await expect(page.locator("#loading")).toHaveText(kept);
  await page.mouse.wheel(0, -2000);
  await expect(page.locator("#loading")).toHaveText("Loading the editor…");
  await letThrough();
  expect(await page.evaluate(() => [window.molatWriter.isBusy(), window.molatWriter.changes.length, window.scrollY])).toEqual([false, 0, 0]);
});
