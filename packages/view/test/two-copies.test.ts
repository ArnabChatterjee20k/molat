// @vitest-environment happy-dom
import { createEditor } from "@molat/engine";
import { expect, test, vi } from "vitest";

test("a second copy of this package knows a view the first one mounted takes a paste", async () => {
  const first = await import("../src/index.ts");
  vi.resetModules();
  const second = await import("../src/index.ts");
  expect(second.mountView).not.toBe(first.mountView);

  const surface = document.body.appendChild(document.createElement("div"));
  const view = first.mountView(surface, createEditor());
  let isTaken: boolean | undefined;
  surface.addEventListener("paste", (event) => (isTaken = second.takesPaste(surface, event)), { capture: true });
  surface.dispatchEvent(new Event("paste", { bubbles: true }));
  expect(isTaken).toBe(true);
  view.destroy();
});
