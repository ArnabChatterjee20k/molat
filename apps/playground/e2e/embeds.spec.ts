import { expect, test } from "@playwright/test";

// A 1×1 transparent PNG.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");

test("loads embed images through /image, and takes out the ones it refuses", async ({ page }) => {
  const requested: string[] = [];
  const outside: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.hostname !== "localhost") outside.push(request.url());
  });
  await page.route("**/image?*", (route) => {
    const target = new URL(route.request().url()).searchParams.get("url")!;
    requested.push(target);
    // Serve YouTube's thumbnail; refuse the rest, as molat-server does for images it doesn't know.
    return target.startsWith("https://i.ytimg.com/")
      ? route.fulfill({ status: 200, contentType: "image/png", body: png })
      : route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"unknown-image"}' });
  });
  await page.route("**/image", (route) => route.fulfill({ status: 400, contentType: "application/json", body: '{"error":"invalid-url"}' }));
  await page.goto("/embeds.html");
  await expect(page.locator("molat-embed").first()).toBeVisible();
  await expect(page.locator("#no-server")).toBeHidden();

  const youtube = page.locator("molat-embed").first();
  const thumbnail = youtube.locator("img.thumbnail");
  await expect(thumbnail).toHaveAttribute("src", "/image?url=https%3A%2F%2Fi.ytimg.com%2Fvi%2FdQw4w9WgXcQ%2Fhqdefault.jpg");
  await expect.poll(() => thumbnail.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth)).toBe(1);

  // Vimeo has no thumbnail URL without unfurling, so check a refused image directly.
  await page.evaluate(() => {
    const element = document.createElement("molat-embed") as HTMLElement & { imageSource: (url: string) => string; embed: unknown };
    element.id = "refused";
    element.imageSource = (url) => `/image?url=${encodeURIComponent(url)}`;
    element.embed = { provider: "link", id: "", url: "https://news.example/", title: "A story", image: "https://news.example/cover.png" };
    document.body.append(element);
  });
  await expect.poll(() => requested).toContain("https://news.example/cover.png");
  await expect(page.locator("#refused img")).toHaveCount(0);
  await expect(page.locator("#refused")).toContainText("A story");
  // Nothing loads from provider hosts directly.
  expect(outside).toEqual([]);
});

test("without molat-server the page says so and asks it for no images", async ({ page }) => {
  const images: string[] = [];
  page.on("request", (request) => void (request.url().includes("/image?") && images.push(request.url())));
  // As a static host answers.
  await page.route("**/image", (route) => route.fulfill({ status: 404, contentType: "text/html", body: "<h1>Not found</h1>" }));
  await page.goto("/embeds.html");
  await expect(page.locator("#no-server")).toBeVisible();
  await expect(page.locator("#images-off")).toBeHidden();
  await expect(page.locator("molat-embed")).toHaveCount(4);
  await expect(page.locator("molat-embed").first().getByRole("button")).toBeVisible();
  expect(images).toEqual([]);
});

test("a molat-server with images turned off is not reported as missing, and still unfurls links", async ({ page }) => {
  const asked: string[] = [];
  // As molat-server answers with MOLAT_IMAGES=off: a bare 404 for the route it doesn't have.
  await page.route(/\/image(\?|$)/, (route) => {
    asked.push(new URL(route.request().url()).search);
    return route.fulfill({ status: 404 });
  });
  await page.route("**/unfurl*", (route) =>
    route.request().headers()["authorization"] === "Bearer t"
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ provider: "link", id: "", url: "https://en.wikipedia.org/wiki/Hypertext", title: "Hypertext, unfurled" }) })
      : route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"unauthorized"}' }),
  );
  await page.goto("/embeds.html#token=t");
  await expect(page.locator("#images-off")).toBeVisible();
  await expect(page.locator("#no-server")).toBeHidden();
  await expect(page.locator("molat-embed").last()).toContainText("Hypertext, unfurled");
  // Only the check itself.
  expect(asked).toEqual([""]);
});

test("a link card refused with 429 fills itself in after Retry-After", async ({ page }) => {
  const asked: number[] = [];
  await page.route(/\/image(\?|$)/, (route) => route.fulfill({ status: 404 }));
  await page.route("**/unfurl*", (route) => {
    const target = new URL(route.request().url()).searchParams.get("url");
    if (target !== "https://en.wikipedia.org/wiki/Hypertext") return route.fulfill({ status: 400, contentType: "application/json", body: '{"error":"invalid-url"}' });
    asked.push(Date.now());
    return asked.length === 1
      ? route.fulfill({ status: 429, headers: { "retry-after": "1" }, contentType: "application/json", body: '{"error":"too-many-in-progress","limit":"address"}' })
      : route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ provider: "link", id: "", url: target, title: "Hypertext, unfurled" }) });
  });
  await page.goto("/embeds.html#token=t");
  await expect(page.locator("molat-embed").last()).toContainText("Hypertext, unfurled");
  expect(asked).toHaveLength(2);
  expect(asked[1]! - asked[0]!).toBeGreaterThanOrEqual(900);
});

test("a focused link card keeps keyboard focus when its retry fills it in", async ({ page }) => {
  let asked = 0;
  await page.route(/\/image(\?|$)/, (route) => route.fulfill({ status: 404 }));
  await page.route("**/unfurl*", (route) => {
    const target = new URL(route.request().url()).searchParams.get("url");
    if (target !== "https://en.wikipedia.org/wiki/Hypertext") return route.fulfill({ status: 400, contentType: "application/json", body: '{"error":"invalid-url"}' });
    return ++asked === 1
      ? route.fulfill({ status: 429, headers: { "retry-after": "2" }, contentType: "application/json", body: '{"error":"too-many-in-progress","limit":"address"}' })
      : route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ provider: "link", id: "", url: target, title: "Hypertext, unfurled" }) });
  });
  await page.goto("/embeds.html#token=t");
  const card = page.locator("molat-embed").last();
  // Tab to the last card before the retry.
  await expect(card.getByRole("link")).toBeVisible();
  await page.locator("molat-embed").nth(2).getByRole("link").focus();
  await page.keyboard.press("Tab");
  await expect(card.getByRole("link")).toBeFocused();
  await expect(card).not.toContainText("Hypertext, unfurled");
  await expect(card).toContainText("Hypertext, unfurled");
  await expect(card.getByRole("link")).toBeFocused();
});
