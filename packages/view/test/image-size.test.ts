// @vitest-environment happy-dom
import type { Doc } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";
import { FakeController } from "./fake-controller.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

function imageOf(attrs: Record<string, unknown>): HTMLImageElement {
  const el = document.createElement("div");
  document.body.append(el);
  const doc: Doc = { blocks: [{ id: "i", type: "image", attrs }] };
  view = mountView(el, new FakeController(doc), { input: "contenteditable" });
  return el.querySelector("img")!;
}

describe("image size", () => {
  it("keeps the image's shape before it loads when its size is known", () => {
    const img = imageOf({ src: "https://example.com/a.png", width: 640, height: 480 });
    expect(img.getAttribute("width")).toBe("640");
    expect(img.getAttribute("height")).toBe("480");
    expect(img.style.getPropertyValue("aspect-ratio").replace(/\s/g, "")).toBe("640/480");
  });

  it("sets no ratio without both sides", () => {
    expect(imageOf({ src: "https://example.com/a.png", width: 640 }).style.getPropertyValue("aspect-ratio")).toBe("");
  });
});
