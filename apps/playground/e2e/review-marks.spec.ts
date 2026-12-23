import { expect, test } from "./fixtures.ts";

// light-dark() reads the colour scheme the page declares, so a light-only page on a dark system stays light.
test.beforeEach(async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Computed light-dark() colours are checked in Chromium only.");
  await page.goto("/");
  await page.waitForFunction(() => !!window.molatDemo);
});

/** The computed text colours of an insertion, a deletion and a comment background inside a .molat-view, for the page's declared scheme. */
function computedColours(page: import("@playwright/test").Page, scheme: "light" | "dark") {
  return page.evaluate((declared) => {
    document.documentElement.style.colorScheme = declared;
    const host = document.createElement("div");
    host.className = "molat-view";
    host.innerHTML = '<span data-mark="comment"><ins data-mark="insertion">a</ins><del data-mark="deletion">b</del></span>';
    document.body.append(host);
    const read = (selector: string, property: "color" | "backgroundColor") => getComputedStyle(host.querySelector(selector)!)[property];
    const result = { insertion: read("ins", "color"), deletion: read("del", "color"), comment: read("span", "backgroundColor") };
    host.remove();
    return result;
  }, scheme);
}

test("a light-only page on a dark system gets the light mark colours", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  const colours = await computedColours(page, "light");
  expect(colours.insertion).toBe("rgb(23, 111, 49)");
  expect(colours.deletion).toBe("rgb(180, 35, 24)");
  expect(colours.comment).toBe("rgba(255, 212, 0, 0.3)");
});

test("a dark page gets the dark mark colours, on a light system too", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  const colours = await computedColours(page, "dark");
  expect(colours.insertion).toBe("rgb(107, 221, 121)");
  expect(colours.deletion).toBe("rgb(255, 168, 154)");
  expect(colours.comment).toBe("rgba(255, 200, 0, 0.14)");
});
