import { expect, test } from "@playwright/test";

// Runs against the production build (`vite preview`), because the service worker is registered only there:
// see the chromium-offline-app-shell project in playwright.config.ts.

test("a cold reload with no network opens and edits a document stored by @molat/offline", async ({ page, context }) => {
  await page.goto("/offline.html");
  await page.waitForFunction(() => !!window.molatOffline);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);

  await page.locator('[data-block-id="note"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" edited");
  expect(await page.evaluate(() => window.molatOffline.text())).toBe("Offline note edited");

  await context.setOffline(true);
  // Closing the provider waits for its last write to the local copy.
  await page.evaluate(() => window.molatOffline.provider.destroy());

  const reloaded = await page.reload();
  // The page came from the worker's cache, not from the browser's own.
  expect(reloaded?.fromServiceWorker()).toBe(true);
  await page.waitForFunction(() => !!window.molatOffline);
  expect(await page.evaluate(() => window.molatOffline.text())).toBe("Offline note edited");

  await page.locator('[data-block-id="note"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  expect(await page.evaluate(() => window.molatOffline.text())).toBe("Offline note edited!");
});

test("the cache holds only built files, never API responses", async ({ page }) => {
  await page.goto("/offline.html");
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  // The page asks for an API path through the worker; it must pass through and stay out of the cache.
  await page.evaluate(() => fetch("/unfurl?doc=x").catch(() => undefined));

  const cached = await page.evaluate(async () => {
    const names = await caches.keys();
    const paths: string[] = [];
    for (const name of names) for (const request of await (await caches.open(name)).keys()) paths.push(new URL(request.url).pathname);
    return { names, paths };
  });
  expect(cached.names).toHaveLength(1);
  expect(cached.names[0]).toMatch(/^molat-playground-/);
  expect(cached.paths).toContain("/offline.html");
  expect(cached.paths.some((path) => path.startsWith("/_app/"))).toBe(true);
  expect(cached.paths.some((path) => path.startsWith("/assets/"))).toBe(false);
  // Built files can have such a name too ("image-tools-….js"); the API never answers under /_app/.
  expect(cached.paths.filter((path) => !path.startsWith("/_app/") && /collab|unfurl|image/.test(path))).toEqual([]);
});

test("a fetched HTML page is not written to the cache", async ({ page }) => {
  await page.goto("/offline.html");
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);

  // Replace the copy saved at install with a marker, then load the page again through the worker.
  const stored = await page.evaluate(async () => {
    const [name] = await caches.keys();
    const cache = await caches.open(name!);
    const key = new URL("/offline.html", location.href).href;
    await cache.put(key, new Response("marker", { headers: { "content-type": "text/html" } }));
    const response = await fetch("/offline.html");
    await response.text();
    return (await (await cache.match(key))!.text());
  });
  expect(stored).toBe("marker");
});

test("built scripts load from /_app/ while the /assets upload proxy is configured", async ({ page }) => {
  const scriptUrls: string[] = [];
  page.on("response", (response) => {
    if (response.request().resourceType() === "script") scriptUrls.push(new URL(response.url()).pathname);
  });
  await page.goto("/offline.html");
  // The page's own module ran, so its scripts came from the preview and not through the proxy to a server.
  await page.waitForFunction(() => !!window.molatOffline);
  expect(scriptUrls.length).toBeGreaterThan(0);
  for (const path of scriptUrls) expect(path, path).toMatch(/^\/_app\/.+\.js$/);
});
