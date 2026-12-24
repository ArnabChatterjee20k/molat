import { expect, copies, openDemo, surfaceOf, test, waitUntilAgentIsDone } from "./fixtures.ts";

const agentTasks = ["Two people can edit the same paragraph", "Agents edit blocks by id, with their own undo"];

test("a visitor types, formats and undoes while the agent writes, and undo leaves the agent's text", async ({ page, inputMode }) => {
  await openDemo(page, inputMode);
  const surface = surfaceOf(page);
  const heading = surface.locator('[data-block-id="h2"]');
  await heading.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" and more");
  await expect(heading).toHaveText("Step 1: the core and more");
  await page.keyboard.press("Control+Shift+ArrowLeft");
  await page.keyboard.press("Control+b");
  await expect(heading.locator("strong")).toHaveText("more");

  await waitUntilAgentIsDone(page);
  await expect(surface.locator('[data-block-id="p1"]')).toHaveText("We ship the editor in three steps. Each step has an owner and a date.");
  for (const task of agentTasks) await expect(surface.locator("li", { hasText: task }).locator(".agent-badge")).toBeVisible();
  const both = await copies(page);
  expect(both.visitor).toBe(both.agent);
  expect(both.visitor).toContain('"more"');

  const undo = page.getByRole("button", { name: "Undo my last edit" });
  for (let press = 0; press < 12 && (await undo.getAttribute("aria-disabled")) === "false"; press++) {
    await undo.click();
    await page.evaluate(() => new Promise(requestAnimationFrame));
  }
  await expect(undo).toHaveAttribute("aria-disabled", "true");
  await expect(heading).toHaveText("Step 1: the core");
  for (const task of agentTasks) await expect(surface).toContainText(task);
  await expect(surface.locator('[data-block-id="p1"]')).toContainText("Each step has an owner and a date.");
});

test("the caret stays where the visitor puts it while the agent types", async ({ page, inputMode }) => {
  await openDemo(page, inputMode);
  const heading = surfaceOf(page).locator('[data-block-id="h2"]');
  await heading.click();
  await expect(page.locator("[data-agent-status]")).toHaveText("typing");
  // Each round moves the caret and types at once, so some of the agent's edits land just after a move.
  for (let round = 0; round < 15; round++) {
    await page.keyboard.press("Home");
    await page.keyboard.type("<");
    await page.keyboard.press("End");
    await page.keyboard.type(">");
  }
  await expect(heading).toHaveText(`${"<".repeat(15)}Step 1: the core${">".repeat(15)}`);
});

test("the tabs show the document as Markdown and its transactions with their authors", async ({ page, inputMode }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openDemo(page, inputMode);
  await waitUntilAgentIsDone(page);
  await page.getByPlaceholder("Add a task as ana").fill("Book the venue");
  await page.keyboard.press("Enter");
  await expect(surfaceOf(page).locator("li", { hasText: "Book the venue" })).toBeVisible();
  await surfaceOf(page).locator('[data-block-id="t1"]').getByRole("checkbox").click();

  await page.locator("[data-demo]").getByRole("button", { name: "Markdown" }).click();
  const markdown = page.locator("[data-markdown]");
  await expect(markdown).toContainText("# Q3 launch plan <!-- b:h1 -->");
  await expect(markdown).toContainText("- [ ] Typing, undo and paste work in Chrome <!-- b:l1/t1/p2 -->");
  await expect(markdown).toContainText("- [ ] Book the venue");

  await page.getByRole("button", { name: "Transactions" }).click();
  const log = page.locator("[data-log]");
  await expect(log.locator(".log-entry", { hasText: "agent" }).first()).toContainText("insert_block t2");
  await expect(log.locator(".log-entry").last()).toHaveText("anaset_block t1 checked: false");
});

test("offline edits wait on each side, then both copies merge", async ({ page, inputMode }) => {
  await openDemo(page, inputMode);
  await expect(page.locator("[data-agent-status]")).toHaveText("typing");
  await page.getByRole("button", { name: "Go offline" }).click();
  await expect(page.locator(".agent-caret")).toBeHidden();
  await expect(page.locator("[data-sync-label]")).toHaveText("Offline");
  await surfaceOf(page).locator('[data-block-id="h1"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" v2");
  await expect(page.locator("[data-sync-label]")).toHaveText("Offline · your edits are waiting");
  // The agent works on in its own copy; none of either side's edits have crossed.
  await expect.poll(async () => (await copies(page)).agent, { timeout: 20_000 }).toContain(agentTasks[1]);
  const apart = await copies(page);
  expect(apart.agent).not.toContain("v2");
  expect(apart.visitor).not.toContain(agentTasks[1]);

  await page.getByRole("button", { name: "Go back online" }).click();
  await expect(page.locator("[data-sync-label]")).toHaveText("Synced");
  await expect(surfaceOf(page)).toContainText(agentTasks[1]!);
  const merged = await copies(page);
  expect(merged.visitor).toBe(merged.agent);
  expect(merged.agent).toContain("Q3 launch plan v2");
});

test("the first line written after deleting everything is plain text, not a title", async ({ page, inputMode }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openDemo(page, inputMode);
  await waitUntilAgentIsDone(page);
  const surface = surfaceOf(page);
  await surface.locator('[data-block-id="h1"]').click();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("Dear Sam");
  await expect(surface.locator("p")).toHaveText("Dear Sam");
  await expect(surface.locator("h1, h2, li")).toHaveCount(0);
});

test("replay starts over with a document that can be edited", async ({ page, inputMode }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openDemo(page, inputMode);
  await waitUntilAgentIsDone(page);
  const title = surfaceOf(page).locator('[data-block-id="h1"]');
  await title.click();
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  await expect(title).toHaveText("Q3 launch plan!");
  await page.getByRole("button", { name: "Replay" }).click();
  await expect(title).toHaveText("Q3 launch plan");
  await title.click();
  await page.keyboard.press("End");
  await page.keyboard.type("?");
  await expect(title).toHaveText("Q3 launch plan?");
});

test("loading and the agent's writing move neither the focus nor the page, and the box keeps its size", async ({ page, inputMode }) => {
  await page.route("**/demo/live-demo.js", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });
  await page.goto(`?input=${inputMode}`, { waitUntil: "load" });
  const box = page.locator("[data-demo]");
  const before = await box.boundingBox();
  await page.waitForFunction(() => !!window.molatLandingDemo);
  await expect(surfaceOf(page)).toBeVisible();
  const after = await box.boundingBox();
  expect(Math.abs(after!.height - before!.height)).toBeLessThan(2);
  await page.evaluate(() => window.scrollTo(0, 500));
  await expect(page.locator("[data-agent-status]")).toHaveText("typing");
  await expect(surfaceOf(page)).toContainText(agentTasks[0]!, { timeout: 10_000 });
  expect(await page.evaluate(() => [document.activeElement === document.body, window.scrollY])).toEqual([true, 500]);
});

test("the demo works at phone width without scrolling sideways", async ({ page, inputMode }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openDemo(page, inputMode);
  await waitUntilAgentIsDone(page);
  const paragraph = surfaceOf(page).locator('[data-block-id="h2"]');
  await paragraph.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" on a phone");
  await expect(paragraph).toHaveText("Step 1: the core on a phone");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const box = (await page.locator("[data-demo]").boundingBox())!;
  for (const name of ["Add", "Undo my last edit", "Go offline", "Replay"]) {
    const button = (await page.locator("[data-demo]").getByRole("button", { name, exact: true }).boundingBox())!;
    expect(button.x + button.width, name).toBeLessThanOrEqual(box.x + box.width);
  }
});

test("without the demo's script the page keeps the document and shows no dead controls", async ({ page }) => {
  await page.route("**/demo/live-demo.js", (route) => route.abort());
  await page.goto("");
  await expect(page.locator("[data-demo-note]")).toContainText("could not load");
  await expect(page.locator("[data-panel=doc]")).toContainText("We ship the editor in three steps.");
  await expect(page.locator("[data-demo] button:visible")).toHaveCount(0);
  await expect(page.locator("[data-demo] .status-chip:visible")).toHaveCount(0);
});
