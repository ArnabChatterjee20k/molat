import { readFileSync } from "node:fs";
import { blockIn, expect, openPage, openPiece, pieceOf, test, typeAtEnd, waitUntilAgentIsDone } from "./fixtures.ts";

const added = "Undo takes back your own edits, never anyone else’s.";

test("a visitor types in the page's own headline while the agent suggests, and decides on each suggestion", async ({ page, inputMode }) => {
  const opening = await openPage(page, inputMode);
  const title = blockIn(opening, "title");
  await expect(page.locator("h1")).toHaveCount(1);
  await title.click({ position: { x: 5, y: 20 } });
  await page.keyboard.press("Home");
  await page.keyboard.type("Hi. ");
  await expect(title).toHaveText("Hi. People and agents edit the same document.");

  await waitUntilAgentIsDone(page);
  const notes = opening.locator(".note");
  await expect(notes).toHaveCount(2);
  await expect(blockIn(opening, "how").locator("ins")).toContainText(added);
  await notes.first().getByRole("button", { name: "Accept" }).click();
  await expect(title).toHaveText("Hi. People and agents edit the same document.");
  await expect(title.locator("ins")).toHaveCount(0);
  // Undo brings the suggestion and its note back; rejected, the headline is still a sentence.
  await opening.getByRole("button", { name: "Undo my last edit" }).click();
  await expect(title.locator("ins")).toHaveText(" and agents");
  await expect(notes).toHaveCount(2);
  await notes.first().getByRole("button", { name: "Reject" }).click();
  await expect(title).toHaveText("Hi. People edit the same document.");
  await expect(opening.locator(".letting-go, .letting-go-line")).toHaveCount(0);
  await notes.first().getByRole("button", { name: "Reject" }).click();
  await expect(blockIn(opening, "how")).not.toContainText(added);
  await expect(notes).toHaveCount(0);
  await expect(opening.locator("[data-opening-status]")).toHaveText("Rejected. Nothing left to review. Undo brings it back.");
  const both = await page.evaluate(() => [JSON.stringify(window.molatLandingDemo.visitor.doc), JSON.stringify(window.molatLandingDemo.agent.doc)]);
  expect(both[0]).toBe(both[1]);
});

test("the agent checks what the visitor wrote, and undo takes back only the visitor's part", async ({ page, inputMode }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const opening = await openPage(page, inputMode);
  await waitUntilAgentIsDone(page);
  const what = blockIn(opening, "what");
  await what.click({ position: { x: 2, y: 8 } });
  await page.keyboard.press("Home");
  await page.keyboard.type("Teh start. ");
  await opening.getByRole("button", { name: "Ask the agent to check my text" }).click();
  await expect(opening.locator("[data-opening-status]")).toHaveText("1 suggestion from the agent.");
  await expect(what.locator("ins")).toHaveText("The");
  await expect(opening.locator(".note", { hasText: "Spelling." })).toBeVisible();
  const undo = opening.getByRole("button", { name: "Undo my last edit" });
  for (let press = 0; press < 12 && (await undo.getAttribute("aria-disabled")) === "false"; press++) {
    await undo.click();
    await page.evaluate(() => new Promise(requestAnimationFrame));
  }
  await expect(what).not.toContainText("start.");
  await expect(blockIn(opening, "how")).toContainText(added);
  await opening.getByRole("button", { name: "Start over" }).click();
  await expect(what).toHaveText(/^Molat is a rich-text editor/);
  await expect(opening.locator(".note")).toHaveCount(2);
});

test("two suggestions in one paragraph can be accepted one right after the other", async ({ page, inputMode }) => {
  const opening = await openPage(page, inputMode);
  await waitUntilAgentIsDone(page);
  const how = blockIn(opening, "how");
  await how.click({ position: { x: 2, y: 8 } });
  await page.keyboard.press("Home");
  await page.keyboard.type("teh teh recieve ");
  await opening.getByRole("button", { name: "Ask the agent to check my text" }).click();
  const notes = opening.locator(".note");
  const inHow = await notes.count();
  // The added sentence, whose green takes half a second to let go, then what is above it in the same paragraph.
  await notes.last().getByRole("button", { name: "Accept" }).click();
  await notes.nth(1).getByRole("button", { name: "Accept" }).click();
  await expect(notes).toHaveCount(inHow - 2);
  // What was fading is gone with the text it was drawn over.
  await expect(opening.locator(".letting-go, .letting-go-line")).toHaveCount(0);
  await expect(how).toContainText(added);
});

test("the status line doesn't outlive what it says", async ({ page, inputMode }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const opening = await openPage(page, inputMode);
  await waitUntilAgentIsDone(page);
  const status = opening.locator("[data-opening-status]");
  const accept = opening.locator(".note").first().getByRole("button", { name: "Accept" });
  await accept.click();
  await expect(status).toHaveText("Accepted. 1 to go. Undo brings it back.");
  await accept.click();
  await expect(status).toHaveText("Accepted. Nothing left to review. Undo brings it back.");
  await opening.getByRole("button", { name: "Undo my last edit" }).click();
  await expect(opening.locator(".note")).toHaveCount(1);
  await expect(status).toBeEmpty();
});

test("suggestions can be reviewed with the keyboard alone, and the focus moves on to what is next", async ({ page, inputMode }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const opening = await openPage(page, inputMode);
  await waitUntilAgentIsDone(page);
  await opening.locator(".note").first().getByRole("button", { name: "Accept" }).focus();
  await page.keyboard.press("Enter");
  await expect(opening.locator(".note")).toHaveCount(1);
  await expect(opening.locator(".note").getByRole("button", { name: "Accept" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(opening.getByRole("button", { name: "Ask the agent to check my text" })).toBeFocused();
  await expect(blockIn(opening, "how").locator("ins")).toHaveCount(0);
});

test("two people edit at once, and edits made with the line cut are all there after", async ({ page, inputMode }) => {
  await openPage(page, inputMode);
  const people = await openPiece(page, "people");
  const you = people.locator("[data-desk=you]");
  const ben = people.locator("[data-desk=ben]");
  await typeAtEnd(page, blockIn(you, "dinner"), " night");
  await expect(blockIn(ben, "dinner")).toHaveText("Release dinner, Friday night");
  await expect(ben.locator(".named-caret")).toBeVisible();

  await people.getByRole("button", { name: "Cut the line" }).click();
  await expect(ben.locator(".named-caret")).toBeHidden();
  await typeAtEnd(page, blockIn(you, "job-1-text"), " today");
  await people.getByRole("button", { name: "Let Ben answer" }).click();
  await expect(blockIn(ben, "cake")).toContainText("I can, on the way over.");
  await typeAtEnd(page, blockIn(ben, "job-1-text"), " (big one)");
  await expect(blockIn(you, "job-1-text")).toHaveText("Book the room today");
  await expect(blockIn(you, "cake")).toHaveText("Still open: who picks up the cake?");
  await expect(you.locator("[data-desk-status]")).toHaveText("6 edits waiting");

  await people.getByRole("button", { name: "Join them again" }).click();
  await expect(you.locator("[data-desk-status]")).toHaveText("in step");
  for (const text of ["today", "(big one)"]) for (const desk of [you, ben]) await expect(blockIn(desk, "job-1-text")).toContainText(text);
  await expect(blockIn(you, "cake")).toContainText("I can, on the way over.");
  await you.getByRole("button", { name: "Undo yours" }).click();
  await expect(blockIn(ben, "job-1-text")).not.toContainText("today");
  await expect(blockIn(ben, "job-1-text")).toContainText("(big one)");
});

test("whole-block edits wait as suggestions, and rejecting them all gives the text back", async ({ page, inputMode }) => {
  await openPage(page, inputMode);
  const suggestions = await openPiece(page, "suggestions");
  const panel = suggestions.locator("molat-suggestions-panel");
  await expect(panel).toContainText("Suggestions (1)");
  await suggestions.getByRole("button", { name: "Make a quote" }).click();
  await expect(suggestions.locator("molat-editor blockquote")).toContainText("Write the announcement.");
  await blockIn(suggestions, "task-1-text").click();
  await suggestions.getByRole("button", { name: "Move up" }).click();
  await suggestions.getByRole("button", { name: "Take out" }).click();
  await expect(panel).not.toContainText("Suggestions (1)");
  await panel.getByRole("button", { name: "Reject all", exact: true }).click();
  await expect(panel).toContainText("No suggestions.");
  await expect(suggestions.locator("molat-editor blockquote")).toHaveCount(0);
  await expect(suggestions.locator("molat-editor .molat-editor-surface > *").last()).toHaveText("Ana owns the text, Ben owns the demo.");

  await suggestions.getByRole("switch", { name: "Suggest changes" }).click();
  await typeAtEnd(page, blockIn(suggestions, "publish"), " it");
  await expect(blockIn(suggestions, "publish")).toHaveText("Before we publish it");
  await expect(panel).toContainText("No suggestions.");
});

test("a changed number reaches the chart, the file, the slides and the downloads, and read-only stops edits", async ({ page, inputMode }) => {
  await openPage(page, inputMode);
  const report = await openPiece(page, "report");
  await expect(report.locator("[data-file-changes]")).toHaveText("nothing to commit");
  const number = blockIn(report, "r1mt");
  await number.scrollIntoViewIfNeeded();
  await number.click();
  await page.keyboard.press("End");
  await page.keyboard.type("5");
  await expect(report.locator("[data-file-changes]")).toHaveText("+2 −2");
  await expect(report.locator("[data-file] ins").first()).toContainText("1.65");
  await expect(report.locator("[data-file] ins").last()).toContainText("1.65");
  await expect(report.locator("molat-editor molat-chart")).toBeVisible();

  await report.getByRole("button", { name: "Present" }).click();
  const slides = page.locator("molat-presentation");
  await expect(page.locator(".molat-slide")).toContainText("1.65");
  await expect(page.locator(".molat-slide-counter")).toHaveText("1 / 2");
  await page.keyboard.press("Escape");
  await expect(page.locator(".molat-slide")).toBeHidden();
  expect(await slides.count()).toBe(1);

  for (const [name, file, start] of [["PDF", "latency.pdf", "%PDF"], ["PowerPoint", "latency.pptx", "PK"]] as const) {
    const download = page.waitForEvent("download");
    await report.getByRole("button", { name, exact: true }).click();
    const saved = await download;
    expect(saved.suggestedFilename()).toBe(file);
    expect(readFileSync(await saved.path(), "latin1").slice(0, start.length)).toBe(start);
  }

  await report.getByRole("switch", { name: "Read-only" }).click();
  await number.click();
  await page.keyboard.type("9");
  await expect(number).toHaveText("1.65");
  for (const name of ["Undo", "Put the measured numbers back"]) {
    const button = report.getByRole("button", { name, exact: true });
    await expect(button).toHaveAttribute("aria-disabled", "true");
    await button.click({ force: true });
    await expect(number).toHaveText("1.65");
  }
  await report.getByRole("switch", { name: "Read-only" }).click();
  await report.getByRole("button", { name: "Put the measured numbers back" }).click();
  await expect(number).toHaveText("1.6");
});

test("the ledger lists what the visitor and the agent did anywhere on the page, as it happens", async ({ page, inputMode }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const opening = await openPage(page, inputMode);
  await waitUntilAgentIsDone(page);
  await opening.locator(".note").first().getByRole("button", { name: "Accept" }).click();
  const ledger = await openPiece(page, "ledger");
  const lines = ledger.locator(".ledger-line");
  await expect(lines).toHaveCount(2);
  await expect(lines.first()).toContainText("remove_mark insertion title");
  await expect(lines.first().locator(".ledger-author")).toHaveText("you");
  await expect(lines.last().locator(".ledger-author")).toHaveText("agent");
  await typeAtEnd(page, blockIn(ledger, "line"), " Yes");
  await expect(lines.first()).toContainText("insert_inline line @37 +4 · 4 transactions");
  await expect(ledger.locator("[data-ledger-count]")).toHaveText("6 transactions on this page so far");
});

test("an accepted addition lets go of its green for a pointer, and not for the keyboard", async ({ page, inputMode }) => {
  const opening = await openPage(page, inputMode);
  await page.evaluate(() => {
    const place = document.querySelector("[data-opening-document]")!;
    new MutationObserver((records) => {
      for (const { addedNodes } of records) for (const node of addedNodes) if ((node as Element).className === "letting-go-line") document.body.dataset.played = "";
    }).observe(place, { childList: true });
  });
  const undo = opening.getByRole("button", { name: "Undo my last edit" });
  const accept = opening.locator(".note").first().getByRole("button", { name: "Accept" });
  await accept.focus();
  await page.keyboard.press("Enter");
  await expect(blockIn(opening, "title").locator("ins")).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveAttribute("data-played");
  await undo.click();
  await accept.click();
  await expect(page.locator("body")).toHaveAttribute("data-played", "");
  await expect(opening.locator(".letting-go, .letting-go-line")).toHaveCount(0);
});

test("on a phone the headline and the agent's suggestion on it are on the first screen together", async ({ page, inputMode }) => {
  await page.setViewportSize({ width: 390, height: 664 });
  const opening = await openPage(page, inputMode);
  await waitUntilAgentIsDone(page);
  await expect(opening.locator("h1")).toBeInViewport({ ratio: 1 });
  await expect(opening.locator(".note").first()).toBeInViewport({ ratio: 1 });
});

test("the agent's edit goes in, is refused after the visitor changes the block, and goes in once it has read again", async ({ page, inputMode }) => {
  await openPage(page, inputMode);
  const agent = await openPiece(page, "agent");
  const paragraph = blockIn(agent, "p1");
  const answer = agent.locator("[data-answer]");
  await agent.getByRole("button", { name: "Run it" }).click();
  await expect(paragraph).toHaveText("Update: The release is planned for Friday.");
  await typeAtEnd(page, paragraph, "!");
  await agent.getByRole("button", { name: "Run it" }).click();
  await expect(answer).toContainText("version_conflict");
  await expect(answer).toContainText("fix: ");
  await expect(paragraph).not.toContainText("Update: Update:");
  await agent.getByRole("button", { name: "Read p1 again" }).click();
  await agent.getByRole("button", { name: "Run it" }).click();
  await expect(paragraph).toContainText("Update: Update:");
});

test("loading and the agent's typing move neither the focus nor the page", async ({ page, inputMode }) => {
  await page.route("**/demo/live-demo.js", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });
  await page.goto(`?input=${inputMode}`, { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
  const heading = page.locator("h1");
  const below = page.locator(".next-steps");
  const before = [await heading.boundingBox(), await below.boundingBox()];
  await waitUntilAgentIsDone(page);
  expect([await heading.boundingBox(), await below.boundingBox()]).toEqual(before);
  expect(await page.evaluate(() => [document.activeElement === document.body, window.scrollY])).toEqual([true, 0]);
});

for (const width of [320, 390, 768]) {
  test(`every piece works at ${width} px without scrolling sideways`, async ({ page, inputMode }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const opening = await openPage(page, inputMode);
    await waitUntilAgentIsDone(page);
    await blockIn(opening, "title").click();
    await page.keyboard.press("Home");
    await page.keyboard.type("So ");
    await expect(blockIn(opening, "title")).toContainText("So ");
    for (const name of ["people", "suggestions", "report", "ledger", "agent"] as const) {
      const piece = await openPiece(page, name);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), name).toBeLessThanOrEqual(width);
      for (const button of await piece.locator("button:visible").all()) {
        const box = (await button.boundingBox())!;
        expect(box.x + box.width, `${name}: ${await button.textContent()}`).toBeLessThanOrEqual(width);
      }
    }
  });
}

test("without JavaScript the page doesn't say its text can be typed in", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: baseURL! });
  const page = await context.newPage();
  await page.goto("");
  await expect(page.locator("h1")).toHaveText("People and agents edit the same document.");
  await expect(page.getByText("Molat is a rich-text editor for people and AI agents")).toBeVisible();
  await expect(page.getByText("click anywhere in this text and type")).toBeHidden();
  await context.close();
});

test("without the live pieces' script the page keeps its text and shows no dead controls", async ({ page }) => {
  await page.route("**/demo/live-demo.js", (route) => route.abort());
  await page.goto("");
  const opening = pieceOf(page, "opening");
  await expect(opening).toContainText("could not load");
  await expect(opening.locator("h1")).toHaveText("People and agents edit the same document.");
  const rows = pieceOf(page, "report").locator("tbody tr");
  const colorOf = (row: number) => rows.nth(row).locator("td").first().evaluate((cell) => getComputedStyle(cell).color);
  expect(await colorOf(0)).toBe(await colorOf(1));
  for (const name of ["opening", "people", "suggestions", "report", "ledger", "agent"] as const) {
    const piece = pieceOf(page, name);
    await piece.scrollIntoViewIfNeeded();
    await expect(piece).toHaveAttribute("data-failed", "");
    await expect(piece.locator("[data-live-control]:visible")).toHaveCount(0);
  }
});
