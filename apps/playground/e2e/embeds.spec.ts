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
  await page.goto("/embeds.html");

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
