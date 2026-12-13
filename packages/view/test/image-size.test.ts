// @vitest-environment happy-dom
import type { Doc } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";
import { createTestEditor } from "./editor.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

function imageOf(attrs: Record<string, string | number>): HTMLImageElement {
  const el = document.createElement("div");
  document.body.append(el);
  const doc: Doc = { blocks: [{ id: "i", type: "image", attrs }] };
  view = mountView(el, createTestEditor(doc), { input: "contenteditable" });
  return el.querySelector("img")!;
}

describe("image size", () => {
  it("keeps the image's shape before it loads when its size is known", () => {
    const img = imageOf({ src: "https://example.com/a.png", width: 640, height: 480 });
    expect(img.getAttribute("width")).toBe("640");
    expect(img.getAttribute("height")).toBe("480");
    expect(img.style.getPropertyValue("aspect-ratio").replace(/\s/g, "")).toBe("auto640/480");
  });

  it("falls back to the picture's own shape when the stored size is wrong, as `auto` does", () => {
    const img = imageOf({ src: "https://example.com/a.png", width: 10, height: 10 });
    expect(img.style.getPropertyValue("aspect-ratio")).toMatch(/^auto\b/);
  });

  it("sets no ratio without both sides", () => {
    expect(imageOf({ src: "https://example.com/a.png", width: 640 }).style.getPropertyValue("aspect-ratio")).toBe("");
  });
});
