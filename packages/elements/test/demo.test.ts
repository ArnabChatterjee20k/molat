// @vitest-environment happy-dom
// Smoke test for the demo page: it runs the real elements on the real engine and view.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { cleanup, settle } from "./dom.ts";

test("typing / in the demo opens the slash menu and Enter changes the block", { timeout: 10_000 }, async () => {
  const html = readFileSync(join(import.meta.dirname, "../demo/index.html"), "utf8");
  document.body.innerHTML = html.match(/<body>([\s\S]*)<\/body>/)![1]!.replace(/<script[\s\S]*?<\/script>/g, "");
  await import("../demo/main.ts");
  await settle();

  const surface = document.querySelector<HTMLElement>("#surface")!;
  surface.focus();
  const last = surface.querySelector('[data-block-id="b4"]')!;
  document.getSelection()!.collapse(last, 0);
  document.dispatchEvent(new Event("selectionchange"));
  await settle();

  for (const char of "/hea") {
    surface.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data: char, bubbles: true, cancelable: true }));
    await settle();
  }
  const menu = document.querySelector("ui-trigger-menu") as HTMLElement & { open: boolean };
  expect(menu.open).toBe(true);

  surface.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
  expect(menu.open).toBe(false);
  expect(surface.querySelector('[data-block-id="b4"]')!.tagName).toBe("H1");
  expect(surface.querySelector('[data-block-id="b4"]')!.textContent).toBe("");
  await cleanup();
});
