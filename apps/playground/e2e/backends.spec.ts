// <molat-editor> on the example backends in examples/backends, as someone following their READMEs would run it.
import type { Browser, Page, Route } from "@playwright/test";
import { createRestServer } from "@molat/example-backend-rest/server";
import { createSyncServer } from "@molat/example-backend-rest-sse/server";
import { startProject } from "../../../examples/backends/appwrite/test/project.ts";
import { gitHubWithVault } from "../../../examples/backends/github/test/vault.ts";
import { startServer } from "../../../packages/backend-molat/test/molat-server.ts";
import { createGitHubServer, serveSameOrigin, type SameOrigin } from "./backend-servers.ts";
import { expect, test } from "./fixtures.ts";

const userOf = (token: string): string | undefined => /^token:(\w+)$/.exec(token)?.[1];

/** The text of the document's blocks, as this page shows them. */
const blocks = (page: Page) => page.locator("molat-editor [data-block-id]");
const textbox = (page: Page) => page.locator("molat-editor [role=textbox]");
const status = (page: Page) => page.locator("#status");

/** Whether this browser keeps `text` for user ada. Runs in the page. */
async function isKept(text: string): Promise<boolean> {
  const db = await new Promise<IDBDatabase>((resolve) => {
    const request = indexedDB.open("molat-user-ada");
    request.onsuccess = () => resolve(request.result);
  });
  const records = await new Promise<{ bytes: Uint8Array }[]>((resolve) => {
    const request = db.transaction("updates").objectStore("updates").getAll();
    request.onsuccess = () => resolve(request.result);
  });
  db.close();
  return records.some(({ bytes }) => new TextDecoder().decode(bytes).includes(text));
}

/** Types at the end of the first block, or in front of it. */
async function type(page: Page, text: string, at: "End" | "Home" = "End"): Promise<void> {
  await blocks(page).first().click();
  await page.keyboard.press(at);
  await page.keyboard.type(text);
}

/** A page of its own browser profile, as another person's. */
async function openAs(browser: Browser, url: string, credential?: string, key = "credential"): Promise<Page> {
  const context = await browser.newContext();
  if (credential !== undefined) await context.addInitScript(([name, secret]) => sessionStorage.setItem(name!, secret!), [key, credential]);
  const page = await context.newPage();
  await page.goto(url);
  return page;
}

/** What both realtime examples must do with two people in one document. */
async function editTogether(ada: Page, grace: Page): Promise<void> {
  await expect(status(ada)).toHaveText("synced");
  await expect(status(grace)).toHaveText("synced");
  await expect(blocks(ada)).toHaveText(["Start"]);
  await expect(blocks(grace)).toHaveText(["Start"]);

  await type(ada, " by Ada");
  await expect(blocks(grace)).toHaveText(["Start by Ada"]);
  await type(grace, "Grace: ", "Home");
  await expect(blocks(ada)).toHaveText(["Grace: Start by Ada"]);

  // Both at once, in one paragraph.
  await Promise.all([ada.keyboard.type("!!!"), grace.keyboard.type("???")]);
  await expect(blocks(ada)).toHaveText(["Grace: ???Start by Ada!!!"]);
  await expect(blocks(grace)).toHaveText(["Grace: ???Start by Ada!!!"]);

  // Each sees where the other's caret is.
  await expect(ada.locator("#peers")).toHaveText("grace at start:10");
  await expect(grace.locator("#peers")).toHaveText("ada at start:25");
  await expect(ada.locator(".molat-peer:not([data-away]) .molat-peer-name")).toHaveAttribute("data-name", "grace");
  await expect(grace.locator(".molat-peer:not([data-away]) .molat-peer-name")).toHaveAttribute("data-name", "ada");

  // Undo takes back only one's own typing. Ada's keys can land between Grace's and split hers into up to three steps.
  let steps = 0;
  for (let shown = await blocks(grace).innerText(); shown.includes("?"); shown = await blocks(grace).innerText()) {
    await grace.keyboard.press("ControlOrMeta+z");
    steps++;
    await expect(blocks(grace)).not.toHaveText([shown]);
  }
  expect(steps).toBeLessThanOrEqual(3);
  await expect(blocks(ada)).toHaveText([/^(Grace: )?Start by Ada!!!$/]);
  for (; steps > 0; steps--) await grace.keyboard.press("ControlOrMeta+Shift+z");
  await expect(blocks(ada)).toHaveText(["Grace: ???Start by Ada!!!"]);
}

test.describe("REST + SSE", () => {
  let site: SameOrigin;
  test.beforeEach(async ({ baseURL }) => {
    site = await serveSameOrigin(baseURL!, (databasePath) =>
      createSyncServer({
        databasePath,
        userFor: (token) => (userOf(token) ? { id: userOf(token)!, name: userOf(token)! } : undefined),
        accessFor: ({ id }) => (id === "reader" ? "read" : "edit"),
      }),
    );
  });
  test.afterEach(() => site.close());
  const url = (user: string, inputMode: string) => `${site.origin}/backends.html?backend=rest-sse&user=${user}&input=${inputMode}`;

  test("two editors edit one document, and catch up after one was cut off", async ({ browser, inputMode }) => {
    // Opened at the same moment: the starting content is there once.
    const [ada, grace] = await Promise.all([openAs(browser, url("ada", inputMode)), openAs(browser, url("grace", inputMode))]);
    await editTogether(ada, grace);

    site.setDown(true);
    await expect(status(ada)).toHaveText("offline");
    await expect(status(grace)).toHaveText("offline");
    await expect(ada.locator("#peers")).toBeEmpty();
    await type(ada, " Ada offline");
    await type(grace, "Grace offline ", "Home");
    // Her edits are kept in her browser, whatever happens to the page.
    await ada.evaluate(() => window.closeDocument());
    await ada.reload();
    await expect(blocks(ada)).toHaveText(["Grace: ???Start by Ada!!! Ada offline"]);

    site.setDown(false);
    const both = "Grace offline Grace: ???Start by Ada!!! Ada offline";
    await expect(blocks(ada)).toHaveText([both], { timeout: 15_000 });
    await expect(blocks(grace)).toHaveText([both], { timeout: 15_000 });
    await expect(status(ada)).toHaveText("synced");
    await expect(ada.locator("#peers")).toContainText("grace");

    await grace.context().close();
    await expect(ada.locator("#peers")).toBeEmpty();
    await ada.context().close();
  });

  test("a reader sees the edits as they are made, and can't make any", async ({ browser, inputMode }) => {
    const ada = await openAs(browser, url("ada", inputMode));
    await expect(status(ada)).toHaveText("synced");
    const reader = await openAs(browser, url("reader", inputMode));
    await expect(blocks(reader)).toHaveText(["Start"]);
    await expect(textbox(reader)).toHaveAttribute("aria-readonly", "true");
    await type(reader, "nothing");
    await type(ada, " here");
    await expect(blocks(reader)).toHaveText(["Start here"]);
    await expect(blocks(ada)).toHaveText(["Start here"]);

    // Back while the server is away: the text is in this browser, and still not theirs to change.
    await reader.evaluate(() => window.closeDocument());
    site.setDown(true);
    await reader.reload();
    await expect(blocks(reader)).toHaveText(["Start here"]);
    await expect(textbox(reader)).toHaveAttribute("aria-readonly", "true");
    site.setDown(false);
    await expect(status(reader)).toHaveText("synced", { timeout: 15_000 });
    await expect(textbox(reader)).toHaveAttribute("aria-readonly", "true");
    for (const page of [ada, reader]) await page.context().close();
  });
});

test("Appwrite: two editors edit one document, and catch up after an outage", async ({ browser, baseURL, inputMode }) => {
  const appwrite = await startProject();
  try {
    const url = (user: string) => `${baseURL}/backends.html?${new URLSearchParams({ backend: "appwrite", user, input: inputMode, endpoint: appwrite.endpoint, project: appwrite.project })}`;
    const sessionOf = (id: string) => appwrite.signIn({ id, name: id, labels: ["molat-member", "molat-editor"] });
    const [ada, grace] = await Promise.all([openAs(browser, url("ada"), sessionOf("ada")), openAs(browser, url("grace"), sessionOf("grace"))]);
    await editTogether(ada, grace);

    appwrite.setUnavailable(true);
    await type(ada, " later");
    await expect(status(ada)).toHaveText("offline");
    await expect(blocks(grace)).toHaveText(["Grace: ???Start by Ada!!!"]);
    appwrite.setUnavailable(false);
    await expect(blocks(grace)).toHaveText(["Grace: ???Start by Ada!!! later"], { timeout: 15_000 });
    await expect(status(ada)).toHaveText("synced", { timeout: 15_000 });

    // Someone who opens the document afterwards gets all of it.
    await ada.reload();
    await expect(blocks(ada)).toHaveText(["Grace: ???Start by Ada!!! later"]);
    for (const page of [ada, grace]) await page.context().close();
  } finally {
    await appwrite.close();
  }
});

test("molat-server: two editors edit one document, and lose nothing when the server restarts without what it hadn't written", async ({ browser, baseURL, inputMode }) => {
  const server = await startServer();
  try {
    const url = (user: string) => `${baseURL}/backends.html?${new URLSearchParams({ backend: "molat", user, input: inputMode, endpoint: server.url })}`;
    const tokenOf = (id: string) => server.token({ kind: "user", id }, "edit");
    const [ada, grace] = await Promise.all([openAs(browser, url("ada"), tokenOf("ada")), openAs(browser, url("grace"), tokenOf("grace"))]);
    await editTogether(ada, grace);

    await server.crash();
    await type(ada, " later");
    await expect(blocks(grace)).toHaveText(["Grace: ???Start by Ada!!! later"], { timeout: 15_000 });
    await expect(status(ada)).toHaveText("synced", { timeout: 15_000 });

    // Someone who opens the document afterwards gets all of it.
    const alan = await openAs(browser, url("alan"), tokenOf("alan"));
    await expect(blocks(alan)).toHaveText(["Grace: ???Start by Ada!!! later"]);
    for (const page of [ada, grace, alan]) await page.context().close();
  } finally {
    await server.close();
  }
});

test.describe("plain REST, save and load only", () => {
  let site: SameOrigin;
  test.beforeEach(async ({ baseURL }) => {
    site = await serveSameOrigin(baseURL!, (databasePath) => createRestServer({ databasePath, userFor: userOf, accessFor: (user) => (user === "reader" ? "read" : "edit") }));
  });
  test.afterEach(() => site.close());
  const url = (user: string, inputMode: string, doc = "plan") => `${site.origin}/backends.html?backend=rest&user=${user}&doc=${doc}&input=${inputMode}`;

  test("saves as you type, also after the server was away, and loads it again", async ({ page, browser, inputMode }) => {
    await page.goto(url("ada", inputMode));
    await expect(blocks(page)).toHaveText(["Start"]);
    await type(page, " saved");
    await expect(status(page)).toHaveText("saved");
    await page.reload();
    await expect(blocks(page)).toHaveText(["Start saved"]);

    site.setDown(true);
    await type(page, " twice");
    await expect(status(page)).toHaveText("waiting");
    site.setDown(false);
    await expect(status(page)).toHaveText("saved", { timeout: 15_000 });

    const reader = await openAs(browser, url("reader", inputMode));
    await expect(textbox(reader)).toHaveAttribute("aria-readonly", "true");
    await type(reader, "nothing");
    await expect(blocks(reader)).toHaveText(["Start saved twice"]);
    await reader.context().close();
  });

  test("leaving a document that can't be saved keeps the text here, and saves it on the next visit", async ({ page, inputMode }) => {
    await page.goto(url("ada", inputMode));
    await type(page, " saved");
    await expect(status(page)).toHaveText("saved");
    site.setDown(true);
    await type(page, " kept");
    const failure = await page.evaluate(() => window.closeDocument().then(() => null, (error: { code: string; isKeptInBrowser: boolean }) => [error.code, error.isKeptInBrowser]));
    expect(failure).toEqual(["offline", true]);
    await expect(blocks(page)).toHaveCount(0);

    site.setDown(false);
    page.on("dialog", (dialog) => void dialog.accept());
    await page.reload();
    await expect(blocks(page)).toHaveText(["Start saved kept"]);
    await expect(status(page)).toHaveText("saved");
    await page.reload();
    await expect(blocks(page)).toHaveText(["Start saved kept"]);
  });

  for (const [name, save] of [
    ["offline", (route) => route.abort()],
    ["slow", () => {}],
    ["refusing", (route) => route.fulfill({ status: 413, body: "" })],
  ] satisfies [string, (route: Route) => unknown][]) {
    test(`a reload right after typing loses nothing while the store is ${name}`, async ({ page, inputMode }) => {
      page.on("dialog", (dialog) => void dialog.accept());
      await page.goto(url("ada", inputMode));
      await type(page, " saved");
      await expect(status(page)).toHaveText("saved");
      const answerSave = (route: Route) => (route.request().method() === "GET" ? route.continue() : save(route));
      await page.route("**/molat/**", answerSave);
      await type(page, " one");
      await page.reload();
      await expect(blocks(page)).toHaveText(["Start saved one"]);
      await type(page, " two");
      await page.reload();
      await expect(blocks(page)).toHaveText(["Start saved one two"]);

      await page.unroute("**/molat/**", answerSave);
      await page.reload();
      await expect(blocks(page)).toHaveText(["Start saved one two"]);
      await expect(status(page)).toHaveText("saved");
      await expect(page.locator("#conflict")).toBeHidden();
    });
  }

  test("a crashed tab's text comes back in a new tab, and an open tab's text stays its own", async ({ page, context, inputMode }) => {
    await page.goto(url("ada", inputMode));
    await page.route("**/molat/**", (route) => (route.request().method() === "GET" ? route.continue() : route.abort()));
    await type(page, " crashed");
    await expect(status(page)).toHaveText("waiting");
    // Typed on, so the text is kept again after the failed save.
    await type(page, " here");
    await expect.poll(() => page.evaluate(isKept, "crashed here")).toBe(true);

    const other = await context.newPage();
    await other.goto(url("ada", inputMode));
    await expect(blocks(other)).toHaveText(["Start"]);

    const crash = page.waitForEvent("crash");
    void page.goto("chrome://crash").catch(() => {});
    await crash;
    await other.reload();
    await expect(blocks(other)).toHaveText(["Start crashed here"]);
    await expect(status(other)).toHaveText("saved");
  });

  test("a tab left right after the first keystroke keeps its text to itself, also when the database is deleted", async ({ page, context, inputMode }) => {
    await page.goto(url("ada", inputMode));
    await page.route("**/molat/**", (route) => (route.request().method() === "GET" ? route.continue() : route.abort()));
    await type(page, " x");
    // Headless Chrome calls every tab visible, so the page is told that it is hidden.
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
      Reflect.deleteProperty(document, "visibilityState");
    });
    await expect.poll(() => page.evaluate(isKept, "Start x")).toBe(true);
    const other = await context.newPage();
    await other.goto(url("ada", inputMode));
    await expect(blocks(other)).toHaveText(["Start"]);
    await other.close();

    await page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const request = indexedDB.deleteDatabase("molat-user-ada");
          request.onsuccess = () => resolve();
          request.onerror = () => reject(request.error);
        }),
    );
    await type(page, " more");
    expect(await page.evaluate(() => window.closeDocument().then(() => null, (error: { isKeptInBrowser: boolean }) => error.isKeptInBrowser))).toBe(true);
    page.on("dialog", (dialog) => void dialog.accept());
    await page.reload();
    await expect(blocks(page)).toHaveText(["Start x more"]);
  });

  test("words typed after a conflict come back with the document they were typed in", async ({ page, browser, inputMode }) => {
    page.on("dialog", (dialog) => void dialog.accept());
    await page.goto(url("ada", inputMode));
    const grace = await openAs(browser, url("grace", inputMode));
    await type(grace, " Grace's");
    await expect(status(grace)).toHaveText("saved");
    await type(page, " Ada's");
    await expect(page.locator("#conflict")).toBeVisible();
    site.setDown(true);
    await type(page, " last");
    expect(await page.evaluate(() => window.closeDocument().then(() => null, (error: { isKeptInBrowser: boolean }) => error.isKeptInBrowser))).toBe(true);

    site.setDown(false);
    await page.reload();
    await expect(blocks(page)).toHaveText(["Start Ada's last"]);
    await expect(page.locator("#conflict-text")).toContainText("Your version is kept as");
    await expect(status(page)).toHaveText("saved");
    await page.locator("#open-theirs").click();
    await expect(blocks(page)).toHaveText(["Start Grace's"]);
    await grace.context().close();
  });

  test("of two people's versions neither is lost, and the second chooses", async ({ browser, inputMode }) => {
    const ada = await openAs(browser, url("ada", inputMode));
    await type(ada, " together");
    await expect(status(ada)).toHaveText("saved");
    const grace = await openAs(browser, url("grace", inputMode));
    await expect(blocks(grace)).toHaveText(["Start together"]);

    await type(ada, " Ada's");
    await expect(status(ada)).toHaveText("saved");
    await type(grace, " Grace's");
    await expect(grace.locator("#conflict")).toBeVisible();
    const draftId = /kept as (\S+)\./.exec((await grace.locator("#conflict-text").textContent())!)![1]!;

    const draft = await openAs(browser, url("grace", inputMode, draftId));
    await expect(blocks(draft)).toHaveText(["Start together Grace's"]);
    await ada.reload();
    await expect(blocks(ada)).toHaveText(["Start together Ada's"]);

    await grace.locator("#replace-theirs").click();
    await expect(grace.locator("#conflict")).toBeHidden();
    await expect(status(grace)).toHaveText("saved");
    await ada.reload();
    await expect(blocks(ada)).toHaveText(["Start together Grace's"]);
    for (const page of [ada, grace, draft]) await page.context().close();
  });
});

test("GitHub: a vault file is edited, each save is a commit in the history, and an old version is restored", async ({ browser, baseURL, inputMode }) => {
  const github = gitHubWithVault();
  const site = await serveSameOrigin(baseURL!, () => createGitHubServer(github));
  try {
    const { owner, repo, token } = github;
    const url = (user: string) => `${site.origin}/backends.html?${new URLSearchParams({ backend: "github", endpoint: "/molat", owner, repo, folder: "vault", doc: "Welcome", user, input: inputMode })}`;
    const versions = (page: Page) => page.locator("molat-history-panel .molat-history-subject");
    const ada = await openAs(browser, url("ada"), token, "github-token");
    await expect(blocks(ada).first()).toHaveText("Welcome");
    await expect(versions(ada)).toHaveText(["Add Welcome.md"]);

    await type(ada, " Ada");
    await expect(status(ada)).toHaveText("saved");
    await expect(versions(ada)).toHaveText(["Add block ids to Welcome", "Add Welcome.md"]);
    expect(github.commits[0]!.authorName).toBe("ada");

    await ada.getByRole("button", { name: /^Restore the version from/ }).last().click();
    await ada.getByRole("alertdialog").getByRole("button", { name: "Restore" }).click();
    await expect(versions(ada)).toHaveText([/^Restore Welcome to /, "Add block ids to Welcome", "Add Welcome.md"]);
    await expect(blocks(ada).first()).toHaveText("Welcome");

    // Someone pushes to another paragraph: it shows after the next save, and typing goes on where it was.
    const welcomeFile = (): string => new TextDecoder().decode(github.files.get("vault/Welcome.md"));
    await type(ada, " to");
    await expect.poll(welcomeFile).toContain("Welcome to <!-- b:");
    await expect(status(ada)).toHaveText("saved");
    github.commitFile("vault/Welcome.md", welcomeFile().replace("a small vault", "their small vault"), "Push");
    await ada.keyboard.type(" our");
    await expect(blocks(ada).nth(1)).toContainText("their small vault");
    await ada.keyboard.type(" vault");
    await expect.poll(welcomeFile).toContain("Welcome to our vault <!-- b:");
    expect(welcomeFile()).toContain("their small vault");
    await expect(ada.locator("#conflict")).toBeHidden();

    // Someone replaces all of it: their version stays, and hers is kept as a draft in the folder.
    github.commitFile("vault/Welcome.md", "# Pushed\n", "Push");
    await type(ada, " again");
    await expect(ada.locator("#conflict")).toBeVisible();
    expect(new TextDecoder().decode(github.files.get("vault/Welcome.md"))).toBe("# Pushed\n");
    const draft = [...github.files.keys()].find((path) => path.startsWith("vault/draft-"))!;
    expect(new TextDecoder().decode(github.files.get(draft))).toContain("Welcome to our vault again");

    github.access = { permissions: { pull: true, push: false } };
    const reader = await openAs(browser, url("reader"), token, "github-token");
    await expect(blocks(reader)).toHaveText(["Pushed"]);
    await expect(textbox(reader)).toHaveAttribute("aria-readonly", "true");
    await expect(versions(reader).first()).toBeVisible();
    await expect(reader.getByRole("button", { name: /^Restore the version from/ })).toHaveCount(0);
    for (const page of [ada, reader]) await page.context().close();
  } finally {
    await site.close();
  }
});

test("GitHub: the token goes to no other server than the page's own, and one that doesn't work is asked for again", async ({ browser, baseURL }) => {
  const github = gitHubWithVault();
  const site = await serveSameOrigin(baseURL!, () => createGitHubServer(github));
  const other = await serveSameOrigin(baseURL!, () => createGitHubServer(github));
  try {
    const { owner, repo, token } = github;
    const url = (endpoint: string) => `${site.origin}/backends.html?${new URLSearchParams({ backend: "github", endpoint, owner, repo, folder: "vault", doc: "Welcome" })}`;
    const page = await (await browser.newContext()).newPage();
    const answers = [null, "mistyped", token];
    const asked: string[] = [];
    page.on("dialog", (dialog) => {
      asked.push(dialog.message());
      const answer = answers.shift();
      void (answer ? dialog.accept(answer) : dialog.dismiss());
    });
    await page.goto(url("/molat"));
    await expect(status(page)).toHaveText(/needs a GitHub token/);
    await page.reload();
    await expect(status(page)).toHaveText(/^error: /);
    await expect(status(page)).not.toHaveText(/needs a GitHub token/);
    await page.reload();
    await expect(blocks(page).first()).toHaveText("Welcome");
    await page.reload();
    await expect(blocks(page).first()).toHaveText("Welcome");
    expect(asked).toHaveLength(3);

    // The token is in the tab now.
    const before = github.requests.length;
    for (const endpoint of [`${other.origin}/molat`, `//${new URL(other.origin).host}/molat`]) {
      await page.goto(url(endpoint));
      await expect(status(page)).toHaveText(/must be on this page's own server/);
    }
    expect(github.requests).toHaveLength(before);
    await page.context().close();
  } finally {
    await site.close();
    await other.close();
  }
});

test("local only: two tabs share the document and it is there again later, with no server asked", async ({ context, inputMode }) => {
  const asked: string[] = [];
  context.on("request", (request) => {
    if (["fetch", "xhr", "eventsource"].includes(request.resourceType())) asked.push(request.url());
  });
  const url = `/backends.html?backend=local&input=${inputMode}`;
  const [first, second] = await Promise.all([context.newPage(), context.newPage()]);
  await Promise.all([first.goto(url), second.goto(url)]);
  await expect(blocks(first)).toHaveText(["Start"]);
  await expect(blocks(second)).toHaveText(["Start"]);

  await context.setOffline(true);
  await type(first, " here");
  await expect(blocks(second)).toHaveText(["Start here"]);
  await type(second, "Both ", "Home");
  await expect(blocks(first)).toHaveText(["Both Start here"]);
  await context.setOffline(false);

  await first.close();
  await second.evaluate(() => window.closeDocument());
  await second.reload();
  await expect(blocks(second)).toHaveText(["Both Start here"]);
  await expect(status(second)).toHaveText("kept in this browser");
  expect(asked).toEqual([]);
});
