import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures.ts";

// The embeds package, served by the playground's Vite server from the workspace.
const embedsModule = `/@fs${fileURLToPath(new URL("../../../packages/embeds/src/index.ts", import.meta.url))}`;

/** Mounts a `<molat-embed widgets>` showing `html` under a provider with no scripts of its own. `boxHeight` reads its box height. */
async function mountWidget(page: import("@playwright/test").Page, id: string, html: string): Promise<void> {
  await page.evaluate(
    async ([module, id, html]) => {
      const embeds = await import(/* @vite-ignore */ module);
      embeds.defineMolatEmbed();
      const scriptless = { ...embeds.x, widget: { ...embeds.x.widget, scriptSrc: [], frameSrc: [] } };
      const element = document.createElement("molat-embed") as HTMLElement & { providers: unknown; embed: unknown };
      element.id = id;
      element.setAttribute("widgets", "");
      element.providers = [scriptless];
      element.embed = { ...embeds.matchEmbed("https://x.com/someone/status/1", [scriptless]), html };
      document.body.append(element);
    },
    [embedsModule, id, html] as const,
  );
}

const boxHeight = (page: import("@playwright/test").Page, id: string) =>
  page.evaluate((id) => document.getElementById(id)!.shadowRoot!.querySelector<HTMLElement>(".frame")!.style.height, id);

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

test("a widget's frame takes the height of its content, through the hashed size script", async ({ page }) => {
  await mountWidget(page, "tall", '<div style="height:900px"></div>');
  await expect.poll(() => boxHeight(page, "tall")).toBe("900px");
});

test("the widget's CSP runs no inline script but the size script", async ({ page }) => {
  // An inline script in the markup would report another height; the CSP blocks it, so the content's height holds.
  await mountWidget(page, "inline", '<div style="height:200px"></div><script>setInterval(() => parent.postMessage({ type: "molat-embed-size", height: 1234 }, "*"), 20)</script>');
  await expect.poll(() => boxHeight(page, "inline")).toBe("200px");
  await page.waitForTimeout(300);
  expect(await boxHeight(page, "inline")).toBe("200px");
});
