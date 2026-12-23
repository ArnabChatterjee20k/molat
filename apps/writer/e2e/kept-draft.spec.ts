import type { Page } from "@playwright/test";
import { expect, openWriter, test, waitUntilIdle } from "./fixtures.ts";

test.beforeEach(async ({ browserName }) => {
  test.skip(browserName !== "chromium", "Chrome is the only supported browser for now.");
});

const surface = (page: Page) => page.locator(".molat-editor-surface");

/** Reloads as a person would: the last keys, typed here with no pause between them, take some milliseconds to reach the disk. */
async function reload(page: Page): Promise<void> {
  await page.waitForTimeout(500);
  await page.reload();
  await page.waitForFunction(() => !!window.molatWriter);
}

test("a reload keeps the draft, the person's own words and the check's suggestions with their reasons", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=2");
  await expect(page.locator("#kept-state")).toHaveText("Your document is kept in this browser, on this device only.");
  await page.getByRole("button", { name: "Try it with the demo model" }).click();
  await waitUntilIdle(page);
  await page.getByRole("button", { name: "Check", exact: true }).click();
  await waitUntilIdle(page);
  await surface(page).locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" call Ana");
  const before = await page.evaluate(() => JSON.stringify(window.molatWriter.controller.doc));

  await reload(page);
  await expect(surface(page).locator('[data-block-id="notes"]')).toHaveText("My notes: call Ana");
  expect(await page.evaluate(() => JSON.stringify(window.molatWriter.controller.doc))).toBe(before);
  await expect(page.getByRole("list", { name: "By kind" })).toContainText("Grammar (2)");
  await surface(page).locator("ins", { hasText: /^use$/ }).hover();
  const card = page.locator(".molat-suggestion-card-content");
  await expect(card.locator(".molat-suggestion-kind")).toHaveText("Clearer");
  await expect(card).toContainText("The plain word is easier to read.");
  await expect(card.getByRole("button", { name: /keep/ })).toBeVisible();
});

test("Start over brings back the starting text, one undo takes it back, and a reload keeps the result", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=2");
  await page.getByRole("button", { name: "Try it with the demo model" }).click();
  await waitUntilIdle(page);
  await surface(page).locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" call Ana");
  const before = await surface(page).innerText();

  await page.getByRole("button", { name: "Start over" }).click();
  await expect(surface(page).locator("[data-block-id]")).toHaveText(["Launch post: offline sync", "My notes:"]);
  await expect(page.locator("#status")).toHaveText("Started over. Undo brings your text back.");
  await page.keyboard.press("Control+z");
  await expect.poll(() => surface(page).innerText()).toBe(before);

  await page.getByRole("button", { name: "Start over" }).click();
  // The caret is after "My notes:", ready to type.
  await page.keyboard.type(" fresh");
  await reload(page);
  await expect(surface(page).locator("[data-block-id]")).toHaveText(["Launch post: offline sync", "My notes: fresh"]);
});

test("Start over stops an agent that is still writing", async ({ page, inputMode }) => {
  await openWriter(page, inputMode);
  await page.getByRole("button", { name: "Try it with the demo model" }).click();
  await expect(surface(page).locator("h2").first()).toBeVisible();
  await page.getByRole("button", { name: "Start over" }).click();
  await waitUntilIdle(page);
  await expect(surface(page).locator("[data-block-id]")).toHaveText(["Launch post: offline sync", "My notes:"]);
});

test("a second tab shows the same draft and follows along", async ({ page, context, inputMode }) => {
  await openWriter(page, inputMode);
  await surface(page).locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" one");
  const other = await context.newPage();
  await openWriter(other, inputMode);
  await expect(surface(other).locator('[data-block-id="notes"]')).toHaveText("My notes: one");
  await page.bringToFront();
  await page.keyboard.type(" two");
  await expect(surface(other).locator('[data-block-id="notes"]')).toHaveText("My notes: one two");
});

test("where the browser can't store the draft, the page works and says the text is not kept", async ({ page, inputMode }) => {
  await page.addInitScript(() => Object.defineProperty(window, "indexedDB", { value: undefined }));
  await openWriter(page, inputMode);
  await expect(page.locator("#kept-state")).toHaveText("Not kept: this browser can't store it. The text is lost when you reload or close the page.");
  await surface(page).locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" still works");
  await expect(surface(page).locator('[data-block-id="notes"]')).toHaveText("My notes: still works");

  // Another tab shares the text; opening one takes nothing away from what was typed here.
  for (let tab = 0; tab < 4; tab++) {
    const other = await page.context().newPage();
    await other.addInitScript(() => Object.defineProperty(window, "indexedDB", { value: undefined }));
    await openWriter(other, inputMode);
    await expect(surface(other).locator("[data-block-id]")).toHaveText(["Launch post: offline sync", "My notes: still works"]);
    await expect(surface(page).locator("[data-block-id]")).toHaveText(["Launch post: offline sync", "My notes: still works"]);
    await other.close();
  }
});

test("an earlier document that can't be read is said, and Start over removes it and keeps the new one", async ({ page, inputMode }) => {
  await openWriter(page, inputMode);
  await page.waitForTimeout(500);
  // Every stored update becomes bytes nobody can read.
  await page.evaluate(async () => {
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve) => (indexedDB.open(name!).onsuccess = (event) => resolve((event.target as IDBOpenDBRequest).result)));
      for (const store of db.objectStoreNames) {
        await new Promise<void>((resolve) => {
          const tx = db.transaction(store, "readwrite");
          tx.oncomplete = () => resolve();
          tx.objectStore(store).openCursor().onsuccess = (event) => {
            const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
            if (!cursor) return;
            const broken = Object.fromEntries(Object.entries(cursor.value as object).map(([key, value]) => [key, value instanceof Uint8Array ? new Uint8Array([255, 255, 255]) : value]));
            cursor.update(broken);
            cursor.continue();
          };
        });
      }
      db.close();
    }
  });
  await page.reload();
  await page.waitForFunction(() => !!window.molatWriter);
  await expect(page.locator("#kept-state")).toHaveText("Not kept: an earlier document here can't be read. Start over removes it, and keeps this one.");
  await page.getByRole("button", { name: "Start over" }).click();
  await expect(page.locator("#kept-state")).toHaveText("Your document is kept in this browser, on this device only.");
  await page.keyboard.type(" kept again");
  await reload(page);
  await expect(surface(page).locator("[data-block-id]")).toHaveText(["Launch post: offline sync", "My notes: kept again"]);
  await expect(page.locator("#kept-state")).toHaveText("Your document is kept in this browser, on this device only.");
});

test("when the browser never opens its storage, the page opens anyway and says the text is not kept", async ({ page, inputMode }) => {
  await page.addInitScript(() => void (IDBFactory.prototype.open = () => new EventTarget() as IDBOpenDBRequest));
  await openWriter(page, inputMode);
  await expect(page.locator("#kept-state")).toHaveText(/^Not kept: this browser's storage didn't answer/);
  await surface(page).locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" works");
  await expect(surface(page).locator('[data-block-id="notes"]')).toHaveText("My notes: works");
});

test("a rewrite cut off by a reload is taken out; one another tab is still writing is left alone", async ({ page, context, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=2");
  // A model that is never done: it writes two words, then nothing until it is stopped.
  await page.evaluate(() =>
    window.molatWriter.useModel({
      name: "endless",
      isDemo: true,
      async *run(_task, signal) {
        yield "Put simply";
        await new Promise((resolve) => signal?.addEventListener("abort", resolve));
      },
    }),
  );
  const notes = (on: Page) => surface(on).locator('[data-block-id="notes"]');
  await notes(page).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" we should utilize the new sync in order to keep writing on a plane.");
  const text = await notes(page).innerText();
  await page.getByRole("button", { name: "Rewrite" }).click();
  await expect(notes(page).locator("ins")).toBeVisible();

  const other = await context.newPage();
  await openWriter(other, inputMode);
  await expect(notes(other).locator("ins")).toBeVisible();
  await other.waitForTimeout(500);
  await expect(notes(other).locator("ins")).toBeVisible();
  await other.close();

  await page.bringToFront();
  await reload(page);
  await expect(notes(page)).toHaveText(text);
  await expect(notes(page).locator("ins, del")).toHaveCount(0);
  await expect(page.locator("#status")).toHaveText("The page closed while the agent was rewriting. Your words are as they were.");

  // One that finished is a normal suggestion, and a reload keeps it.
  await notes(page).click();
  await page.getByRole("button", { name: "Rewrite" }).click();
  await waitUntilIdle(page);
  const suggested = await notes(page).innerText();
  await reload(page);
  await page.waitForTimeout(1500);
  expect(await notes(page).innerText()).toBe(suggested);
  await expect(notes(page).locator("ins")).toBeVisible();
});
