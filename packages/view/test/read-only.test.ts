// @vitest-environment happy-dom
import type { Block } from "@molat/engine";
import { describe, expect, it } from "vitest";
import { renderReadOnly } from "../src/index.ts";

const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text, marks: [{ type: "bold" }] }] });

describe("renderReadOnly", () => {
  it("renders blocks with the editor's renderers, and nothing is editable", () => {
    const root = document.createElement("div");
    renderReadOnly(root).update([{ id: "h", type: "heading", attrs: { level: 1 }, content: [{ text: "Title" }] }, p("a", "bold")]);
    expect(root.innerHTML).toContain("<h1");
    expect(root.querySelector("strong")?.textContent).toBe("bold");
    expect([...root.querySelectorAll("[data-block-id]")].map((el) => el.getAttribute("data-block-id"))).toEqual(["h", "a"]);
    expect(root.querySelector("[contenteditable=true]")).toBeNull();
    expect(root.isContentEditable).toBe(false);
  });

  it("keeps the elements of blocks that didn't change", () => {
    const root = document.createElement("div");
    const blocks = renderReadOnly(root);
    const a = p("a", "one");
    blocks.update([a, p("b", "two")]);
    const kept = root.querySelector('[data-block-id="a"]');
    blocks.update([a, p("b", "two!")]);
    expect(root.querySelector('[data-block-id="a"]')).toBe(kept);
    expect(root.textContent).toBe("onetwo!");
  });

  it("clears the container", () => {
    const root = document.createElement("div");
    const blocks = renderReadOnly(root);
    blocks.update([p("a", "one")]);
    blocks.clear();
    expect(root.childNodes).toHaveLength(0);
  });

  it("checks link targets like the editor does", () => {
    const root = document.createElement("div");
    renderReadOnly(root).update([{ id: "l", type: "paragraph", content: [{ text: "x", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] }] }]);
    expect(root.querySelector("a")?.hasAttribute("href")).toBe(false);
  });
});
