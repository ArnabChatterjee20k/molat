import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode: mode, browserName }) => {
  test.skip(browserName !== "chromium", "Chrome is the only supported browser for now.");
  await page.goto(`/?input=${mode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

/** Focuses Ana's editor and selects `from` to `to` of a block (a caret when `to` is left out), through her editor. */
function selectInAna(page: Page, blockId: string, from: number, to = from): Promise<void> {
  return page.evaluate(
    ([blockId, from, to]) => {
      const editor = window.molatDemo.a;
      (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
      editor.apply({
        ops: [],
        actor: editor.actor,
        addToHistory: false,
        selectionAfter: { kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } },
      });
    },
    [blockId, from, to] as const,
  );
}

test("Ana comments on a word, replies and resolves with the keyboard, and Ben sees the thread", async ({ page }) => {
  const anaText = page.getByRole("textbox", { name: "Ana" });
  const marked = page.locator('#pane-a [data-block-id="title"] [data-comment-thread]');

  // Mod+Alt+M over "Welcome": a box for the comment opens with the focus in it.
  await selectInAna(page, "title", 0, 7);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  const compose = page.getByRole("textbox", { name: "Comment" });
  await expect(compose).toBeFocused();
  await page.keyboard.type("Is a rename better?");
  await page.keyboard.press("ControlOrMeta+Enter");

  // The words carry the thread, the box is gone, and Ana is back in the text.
  await expect(marked).toHaveText("Welcome");
  await expect(compose).toBeHidden();
  await expect(anaText).toBeFocused();

  // Both panes list the thread, with the words it was started on; Ben's mark arrived through the shared document.
  await expect(page.locator("#pane-a-panel .molat-comment-item")).toContainText(["Welcome"]);
  await expect(page.locator("#pane-a-panel .molat-comment-item")).toContainText(["Is a rename better?"]);
  await expect(page.locator("#pane-b-panel .molat-comment-item")).toContainText(["Is a rename better?"]);

  // The caret in the words opens the thread beside them without taking the focus; Tab goes into the reply box.
  await selectInAna(page, "title", 3);
  const reply = page.getByRole("textbox", { name: "Reply" });
  await expect(reply).toBeVisible();
  await expect(anaText).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(reply).toBeFocused();
  await page.keyboard.type("Keep it.");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.locator(".molat-comment-popover-content .molat-comment-body")).toHaveText(["Is a rename better?", "Keep it."]);

  // Escape closes it and returns to the text.
  await page.keyboard.press("Escape");
  await expect(reply).toBeHidden();
  await expect(anaText).toBeFocused();

  // Choosing the thread in the panel selects its words and opens it, ready for a reply; Escape goes back to the text.
  await page.locator("#pane-a-panel .molat-comment-item").click();
  expect(await page.evaluate(() => window.molatDemo.a.selection)).toEqual({
    kind: "text",
    anchor: { blockId: "title", offset: 0 },
    head: { blockId: "title", offset: 7 },
  });
  await expect(reply).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(reply).toBeHidden();
  await expect(anaText).toBeFocused();

  // Mod+Alt+M with the caret in the words opens the thread again; Resolve closes it and un-highlights the words.
  await selectInAna(page, "title", 3);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await expect(reply).toBeFocused();
  await page.getByRole("button", { name: "Resolve", exact: true }).click();
  await expect(reply).toBeHidden();
  await expect(page.locator("#pane-a-panel summary")).toHaveText("Resolved (1)");
  await expect(page.locator("#pane-a-panel ol[data-open] li")).toHaveCount(0);
  await expect(marked).toHaveText("Welcome");
  await expect(marked).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});

/** Makes Ana's comment service hold back every thread it is asked for, until `answerThreads`. */
const slowThreads = (page: Page) =>
  page.evaluate(() => {
    const popover = document.getElementById("pane-a")!.closest(".pane")!.querySelector("molat-comment-popover")!;
    const store = popover.store!;
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    popover.store = {
      list: (document) => store.list(document),
      get: async (thread) => (await opened, store.get(thread)),
      create: (document, anchor, body) => store.create(document, anchor, body),
      reply: (thread, body) => store.reply(thread, body),
      resolve: (thread, isResolved) => store.resolve(thread, isResolved),
    };
    (window as unknown as { answerThreads: () => void }).answerThreads = open;
  });
const answerThreads = (page: Page) => page.evaluate(() => (window as unknown as { answerThreads: () => void }).answerThreads());

for (const width of [1280, 375]) {
  test(`what is typed right after the comment shortcut goes into the comment, also while a slow thread loads (${width} px wide)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    const title = page.locator('#pane-a [data-block-id="title"]');
    const popover = page.locator(".molat-comment-popover-content:visible");
    const reply = page.getByRole("textbox", { name: "Reply" });
    await selectInAna(page, "title", 0, 7);
    await page.keyboard.press("ControlOrMeta+Alt+KeyM");
    await page.keyboard.type("Rename?");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(title.locator("[data-comment-thread]")).toHaveText("Welcome");
    await slowThreads(page);

    await selectInAna(page, "title", 3);
    await page.keyboard.press("ControlOrMeta+Alt+KeyM");
    await page.keyboard.type("Keep");
    await expect(reply).toHaveValue("Keep");
    await expect(popover).toContainText("Loading comments");
    await expect(popover).toHaveAttribute("data-molat-instant", "");
    const box = (await popover.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);

    // Escape goes back to the text; the words are there the next time.
    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();
    await expect(page.getByRole("textbox", { name: "Ana" })).toBeFocused();
    await page.keyboard.press("ControlOrMeta+Alt+KeyM");
    await page.keyboard.press("End");
    await page.keyboard.type(" it");
    await answerThreads(page);
    await expect(popover.locator(".molat-comment-body")).toHaveText(["Rename?"]);
    await page.keyboard.type(".");
    await expect(reply).toHaveValue("Keep it.");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(popover.locator(".molat-comment-body")).toHaveText(["Rename?", "Keep it."]);
    await expect(title).toHaveText("Welcome to Molat");
  });
}

/** Ana comments "Rename?" on "Welcome", with the keyboard. */
async function commentOnWelcome(page: Page): Promise<void> {
  await selectInAna(page, "title", 0, 7);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await page.keyboard.type("Rename?");
  await page.keyboard.press("ControlOrMeta+Enter");
}

/** Makes one kind of write to Ana's comment service wait for `finishWrites`. */
const holdWrites = (page: Page, name: "create" | "reply" | "resolve") =>
  page.evaluate((name) => {
    const popover = document.getElementById("pane-a")!.closest(".pane")!.querySelector("molat-comment-popover")!;
    const store = popover.store!;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const turn = (write: string) => (write === name ? finished : Promise.resolve());
    popover.store = {
      list: (document) => store.list(document),
      get: (thread) => store.get(thread),
      create: async (document, anchor, body) => (await turn("create"), store.create(document, anchor, body)),
      reply: async (thread, body) => (await turn("reply"), store.reply(thread, body)),
      resolve: async (thread, isResolved) => (await turn("resolve"), store.resolve(thread, isResolved)),
    };
    // One service for the pane, as on any page: the panel hears of what the popover wrote.
    document.querySelector<Element & { store: unknown }>("#pane-a-panel")!.store = popover.store;
    (window as unknown as { finishWrites: () => void }).finishWrites = finish;
  }, name);
const finishWrites = (page: Page) => page.evaluate(() => (window as unknown as { finishWrites: () => void }).finishWrites());

const title = (page: Page) => page.locator('#pane-a [data-block-id="title"]');
const popover = (page: Page) => page.locator(".molat-comment-popover-content:visible");
const reply = (page: Page) => page.getByRole("textbox", { name: "Reply" });

test("after a comment is posted the caret is after its words: the next key adds to the text and replaces nothing", async ({ page }) => {
  await commentOnWelcome(page);
  await expect(popover(page)).toBeHidden();
  await expect(page.getByRole("textbox", { name: "Ana" })).toBeFocused();
  await page.keyboard.type("!");
  await expect(title(page)).toHaveText("Welcome! to Molat");
});

for (const width of [1280, 375]) {
  test(`typing on after sending a new comment never reaches the text: it becomes a reply (${width} px wide)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await holdWrites(page, "create");
    await commentOnWelcome(page);
    await page.keyboard.type(" Or not.");
    await finishWrites(page);
    await expect(popover(page).locator(".molat-comment-body")).toHaveText(["Rename?"]);
    await expect(reply(page)).toBeFocused();
    await page.keyboard.type(" Hm.");
    await expect(reply(page)).toHaveValue(" Or not. Hm.");
    await expect(title(page)).toHaveText("Welcome to Molat");
  });

  test(`the reply box and its buttons are in view on a long thread, before and after it loads (${width} px wide)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await commentOnWelcome(page);
    await expect(title(page).locator("[data-comment-thread]")).toHaveText("Welcome");
    await page.evaluate(async () => {
      const store = document.getElementById("pane-a")!.closest(".pane")!.querySelector("molat-comment-popover")!.store!;
      const [thread] = await store.list("playground-welcome");
      for (let count = 1; count <= 25; count++) await store.reply(thread!.id, `Reply number ${count}, long enough to take a line and then some more`);
    });
    await slowThreads(page);
    await selectInAna(page, "title", 3);
    await page.keyboard.press("ControlOrMeta+Alt+KeyM");
    await expect(popover(page)).toContainText("Loading comments");
    await expectReplyFormInView(page);
    await answerThreads(page);
    await expect(popover(page).locator(".molat-comment-body")).toHaveCount(26);
    await expectReplyFormInView(page);
    await page.keyboard.type("Still here");
    await expectReplyFormInView(page);

    // From the caret, with Tab, too.
    await page.keyboard.press("Escape");
    await selectInAna(page, "start", 0);
    await selectInAna(page, "title", 3);
    await expect(reply(page)).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(reply(page)).toBeFocused();
    await expectReplyFormInView(page);
  });
}

test("the reply box stays in view when a phone's keyboard takes its room", async ({ page, inputMode }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  // Chromium has no on-screen keyboard here: what it does to the page is make the visual viewport shorter.
  await page.addInitScript(() => {
    const visible = Object.assign(new EventTarget(), { width: 375, height: 812, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1 });
    Object.defineProperty(window, "visualViewport", { value: visible });
  });
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await commentOnWelcome(page);
  await expect(title(page).locator("[data-comment-thread]")).toHaveText("Welcome");
  await page.evaluate(async () => {
    const store = document.getElementById("pane-a")!.closest(".pane")!.querySelector("molat-comment-popover")!.store!;
    const [thread] = await store.list("playground-welcome");
    for (let count = 1; count <= 25; count++) await store.reply(thread!.id, `Reply number ${count}`);
  });
  await title(page).evaluate((element) => window.scrollBy(0, element.getBoundingClientRect().top - 250));
  await selectInAna(page, "title", 3);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await expect(popover(page).locator(".molat-comment-body")).toHaveCount(26);
  await expectReplyFormInView(page);
  await page.evaluate(() => {
    const visible = window.visualViewport as unknown as EventTarget & { height: number };
    visible.height = 480;
    visible.dispatchEvent(new Event("resize"));
  });
  await expect.poll(() => popover(page).evaluate((element) => element.getBoundingClientRect().bottom)).toBeLessThanOrEqual(480);
  await expectReplyFormInView(page);
});

/** The whole reply form, box and buttons, is inside the popover's visible part and on the screen. */
async function expectReplyFormInView(page: Page): Promise<void> {
  await expect
    .poll(() =>
      reply(page).evaluate((box) => {
        const form = box.closest("form")!.getBoundingClientRect();
        const popover = box.closest(".molat-comment-popover-content")!.getBoundingClientRect();
        const bottom = Math.min(popover.bottom, window.visualViewport!.height);
        return form.top >= popover.top - 1 && form.bottom <= bottom + 1;
      }),
    )
    .toBe(true);
}

test("words composed with an input method while the last reply is sent are written once", async ({ page }) => {
  await commentOnWelcome(page);
  await expect(popover(page)).toBeHidden();
  await holdWrites(page, "reply");
  await selectInAna(page, "title", 3);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await expect(popover(page).locator(".molat-comment-body")).toHaveText(["Rename?"]);
  await page.keyboard.type("one");
  await page.keyboard.press("ControlOrMeta+Enter");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
  await finishWrites(page);
  await expect(popover(page).locator(".molat-comment-body")).toHaveText(["Rename?", "one"]);
  await cdp.send("Input.imeSetComposition", { text: "にほん", selectionStart: 3, selectionEnd: 3 });
  await cdp.send("Input.insertText", { text: "日本" });
  await expect(reply(page)).toHaveValue("日本");
});

test("when Ben deletes the commented words, Ana's half-written reply stays open and says so", async ({ page }) => {
  await commentOnWelcome(page);
  await expect(popover(page)).toBeHidden();
  await selectInAna(page, "title", 3);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await page.keyboard.type("Half a ");
  await page.evaluate(() => {
    const ben = window.molatDemo.b;
    ben.apply({ ops: [{ type: "remove_inline", blockId: "title", offset: 0, length: 8 }], actor: ben.actor });
  });
  await expect(title(page)).toHaveText("to Molat");
  await expect(popover(page)).toContainText("The commented words were removed from the text.");
  await page.keyboard.type("reply");
  await expect(reply(page)).toHaveValue("Half a reply");
  await expect(title(page)).toHaveText("to Molat");
});

/** Ben deletes "Welcome ", with whatever is commented on it. */
const benDeletesWelcome = (page: Page) =>
  page.evaluate(() => {
    const ben = window.molatDemo.b;
    ben.apply({ ops: [{ type: "remove_inline", blockId: "title", offset: 0, length: 8 }], actor: ben.actor });
  });

for (const width of [1280, 375]) {
  test(`words added to a sent comment can still be sent when Ben deletes the commented words meanwhile (${width} px wide)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await holdWrites(page, "create");
    await commentOnWelcome(page);
    await page.keyboard.type(" Or not.");
    await benDeletesWelcome(page);
    await expect(title(page)).toHaveText("to Molat");
    await finishWrites(page);
    await expect(popover(page)).toContainText("The commented words were removed from the text.");
    await expect(reply(page)).toBeFocused();
    await expect(reply(page)).toHaveValue(" Or not.");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(popover(page).locator(".molat-comment-body")).toHaveText(["Rename?", "Or not."]);
    await expect(title(page)).toHaveText("to Molat");
  });

  test(`words added to a sent comment that was dismissed come back from the comments panel (${width} px wide)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await holdWrites(page, "create");
    await commentOnWelcome(page);
    await page.keyboard.type(" Or not.");
    await page.keyboard.press("Escape");
    await benDeletesWelcome(page);
    await finishWrites(page);
    const item = page.locator("#pane-a-panel .molat-comment-item");
    await expect(item).toContainText("Rename?");
    await expect(popover(page)).toBeHidden();
    await item.click();
    await expect(reply(page)).toBeFocused();
    await expect(reply(page)).toHaveValue(" Or not.");
    await expectReplyFormInView(page);
  });

  test(`a reply that lands while another thread loads, which was deleted, leaves the focus in the popover (${width} px wide)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await commentOnWelcome(page);
    await expect(popover(page)).toBeHidden();
    // A second thread, on "Molat", that the service no longer has.
    await selectInAna(page, "title", 11, 16);
    await page.keyboard.press("ControlOrMeta+Alt+KeyM");
    await page.keyboard.type("Name?");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(popover(page)).toBeHidden();
    await expect(title(page).locator("[data-comment-thread]")).toHaveText(["Welcome", "Molat"]);
    await page.evaluate(async () => {
      const element = document.getElementById("pane-a")!.closest(".pane")!.querySelector("molat-comment-popover")!;
      const store = element.store!;
      const gone = (await store.list("playground-welcome")).find((thread) => thread.anchor.quote === "Molat")!.id;
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => (answer = resolve));
      element.store = {
        list: (document) => store.list(document),
        get: async (thread) => (thread === gone ? (await answered, null) : store.get(thread)),
        create: (document, anchor, body) => store.create(document, anchor, body),
        reply: (thread, body) => store.reply(thread, body),
        resolve: (thread, isResolved) => store.resolve(thread, isResolved),
      };
      (window as unknown as { answerThreads: () => void }).answerThreads = answer;
    });
    await holdWrites(page, "reply");
    await selectInAna(page, "title", 3);
    await page.keyboard.press("ControlOrMeta+Alt+KeyM");
    await expect(popover(page).locator(".molat-comment-body")).toHaveText(["Rename?"]);
    await page.keyboard.type("Keep it");
    await page.keyboard.press("ControlOrMeta+Enter");
    await selectInAna(page, "title", 13);
    await page.keyboard.press("ControlOrMeta+Alt+KeyM");
    await expect(popover(page)).toContainText("Loading comments");
    await finishWrites(page);
    await expect(page.locator("#pane-a-panel .molat-comment-item").first()).toContainText("1 reply");
    await answerThreads(page);
    await expect(popover(page)).toContainText("This comment thread no longer exists.");
    expect(await page.evaluate(() => document.activeElement!.closest(".molat-comment-popover-content") !== null)).toBe(true);
    await page.keyboard.type("x");
    await expect(title(page)).toHaveText("Welcome to Molat");
  });

  test(`someone reading older comments stays there when their reply lands or the words are deleted (${width} px wide)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await commentOnWelcome(page);
    await expect(popover(page)).toBeHidden();
    await page.evaluate(async () => {
      const store = document.getElementById("pane-a")!.closest(".pane")!.querySelector("molat-comment-popover")!.store!;
      const [thread] = await store.list("playground-welcome");
      for (let count = 1; count <= 25; count++) await store.reply(thread!.id, `Reply number ${count}, long enough to take a line and then some more`);
    });
    await holdWrites(page, "reply");
    await selectInAna(page, "title", 3);
    await page.keyboard.press("ControlOrMeta+Alt+KeyM");
    await expect(popover(page).locator(".molat-comment-body")).toHaveCount(26);
    await expectReplyFormInView(page);
    await page.keyboard.type("Mine");
    await page.keyboard.press("ControlOrMeta+Enter");
    const top = () => popover(page).evaluate((element) => element.scrollTop);
    // The answer can only be judged once the page has had a frame to scroll in.
    const settled = () => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await popover(page).hover();
    await page.mouse.wheel(0, -5000);
    await expect.poll(top).toBe(0);
    await finishWrites(page);
    await expect(popover(page).locator(".molat-comment-body")).toHaveCount(27);
    await settled();
    expect(await top()).toBe(0);
    await expect(reply(page)).toBeFocused();
    await benDeletesWelcome(page);
    await expect(popover(page)).toContainText("The commented words were removed from the text.");
    await settled();
    expect(await top()).toBe(0);
  });
}

test("a comment half written is there again when the same words are selected backwards", async ({ page }) => {
  await selectInAna(page, "title", 0, 7);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await page.keyboard.type("Half a comment");
  await page.keyboard.press("Escape");
  await selectInAna(page, "title", 7, 0);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await expect(page.getByRole("textbox", { name: "Comment" })).toHaveValue("Half a comment");
});

test("after Resolve the next key goes after the commented words, not into them", async ({ page }) => {
  await commentOnWelcome(page);
  await expect(popover(page)).toBeHidden();
  await selectInAna(page, "title", 3);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await expect(popover(page).locator(".molat-comment-body")).toHaveText(["Rename?"]);
  await page.getByRole("button", { name: "Resolve", exact: true }).click();
  await expect(popover(page)).toBeHidden();
  await expect(page.getByRole("textbox", { name: "Ana" })).toBeFocused();
  await page.keyboard.type("k");
  await expect(title(page)).toHaveText("Welcomek to Molat");
});

test("when Ben answers or resolves a thread, Ana's panel follows without an edit of hers", async ({ page }) => {
  await selectInAna(page, "title", 0, 7);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await page.keyboard.type("Is a rename better?");
  await page.keyboard.press("ControlOrMeta+Enter");
  const anaPanel = page.locator("#pane-a-panel");
  await expect(anaPanel.locator("[data-open] .molat-comment-item")).toHaveCount(1);

  await page.locator('#pane-b [data-block-id="title"] [data-comment-thread]').click();
  const thread = page.locator(".molat-comment-popover-content[data-open]");
  await thread.getByRole("textbox", { name: "Reply" }).fill("Yes");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(anaPanel.locator(".molat-comment-replies")).toHaveText("1 reply");

  await thread.getByRole("button", { name: "Resolve" }).click();
  await expect(page.locator("#pane-b-panel [data-count]")).toHaveText("1");
  await expect(anaPanel.locator("[data-count]")).toHaveText("1");
  await expect(anaPanel.locator("[data-open] .molat-comment-item")).toHaveCount(0);
});

test("the focus on a thread in Ana's panel stays there while Ben answers it, and Enter still opens it", async ({ page }) => {
  await selectInAna(page, "title", 0, 7);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await page.keyboard.type("Is a rename better?");
  await page.keyboard.press("ControlOrMeta+Enter");
  const item = page.locator("#pane-a-panel [data-open] .molat-comment-item");
  await item.focus();

  await page.evaluate(async () => {
    const ben = document.querySelector("#pane-b-panel molat-comment-panel, molat-comment-panel#pane-b-panel") as HTMLElement & { store: { list(id: string): Promise<{ id: string }[]>; reply(id: string, body: string): Promise<unknown> }; documentId: string };
    const [thread] = await ben.store.list(ben.documentId);
    await ben.store.reply(thread!.id, "Yes");
  });
  await expect(item).toContainText("1 reply");
  await expect(item).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox", { name: "Reply" })).toBeFocused();
});

for (const width of [1280, 390]) {
  test(`Ana deletes a thread with the keyboard and takes it back, and Ben's pane follows (${width} px wide)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await commentOnWelcome(page);
    const markIn = (pane: string) => page.locator(`#pane-${pane} [data-block-id="title"] [data-comment-thread]`);
    const items = (pane: string) => page.locator(`#pane-${pane}-panel .molat-comment-item`);
    const popover = page.locator(".molat-comment-popover-content[data-open]");
    await expect(items("b")).toHaveCount(1);

    await selectInAna(page, "title", 3);
    await expect(page.getByRole("textbox", { name: "Reply" })).toBeVisible();
    // Into the reply box, then past Reply and Resolve to Delete.
    for (let count = 0; count < 4; count++) await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(popover).toContainText("Comment thread deleted.");
    const undo = popover.getByRole("button", { name: "Undo" });
    await expect(undo).toBeFocused();
    for (const pane of ["a", "b"]) {
      await expect(markIn(pane)).toHaveCount(0);
      await expect(items(pane)).toHaveCount(0);
    }

    // The undo shortcut takes back the delete, not the text.
    await page.keyboard.press("ControlOrMeta+KeyZ");
    await expect(page.getByRole("textbox", { name: "Reply" })).toBeFocused();
    for (const pane of ["a", "b"]) {
      await expect(markIn(pane)).toHaveText("Welcome");
      await expect(items(pane)).toHaveCount(1);
    }

    // Deleted for good: Escape goes back to the text, and typing goes there.
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(undo).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(undo).toBeHidden();
    await page.keyboard.type("X");
    await expect(page.locator('#pane-b [data-block-id="title"]')).toContainText("X");
    await expect(markIn("a")).toHaveCount(0);
  });
}
