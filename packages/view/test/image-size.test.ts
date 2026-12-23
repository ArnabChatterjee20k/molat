// @vitest-environment happy-dom
import type { Doc } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";
import { createTestEditor } from "./editor.ts";

let view: EditorView | undefined;
let editor: ReturnType<typeof createTestEditor>;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

function imageOf(attrs: Record<string, string | number>): HTMLImageElement {
  const el = document.createElement("div");
  document.body.append(el);
  const doc: Doc = { blocks: [{ id: "i", type: "image", attrs }] };
  editor = createTestEditor(doc);
  view = mountView(el, editor, { input: "contenteditable" });
  return el.querySelector("img")!;
}

describe("an image's place and caption", () => {
  it("shows a caption as text under the image, at its place in the column", () => {
    const img = imageOf({ src: "https://example.com/a.png", align: "center", caption: "<b>Hills</b>" });
    const figure = img.parentElement!;
    expect(figure.querySelector("figcaption")!.textContent).toBe("<b>Hills</b>");
    expect(figure.querySelector("b")).toBeNull();
    expect([figure.style.textAlign, img.style.display]).toEqual(["center", "block"]);
  });

  it("changes in place, without loading the picture again", () => {
    const img = imageOf({ src: "https://example.com/a.png", caption: "Hills" });
    const figure = img.parentElement!;
    const set = (attrs: Record<string, string | null>) => expect(editor.run("setBlockAttrs", { blockId: "i", attrs }).ok).toBe(true);
    let addressesSet = 0;
    const setAttribute = img.setAttribute.bind(img);
    img.setAttribute = (name, value) => {
      if (name === "src") addressesSet += 1;
      setAttribute(name, value);
    };
    set({ align: "right", caption: "A low sun" });
    expect(document.querySelector("img")).toBe(img);
    expect(figure.textContent).toBe("A low sun");
    expect(figure.style.textAlign).toBe("right");
    set({ align: null, caption: null });
    expect(figure.querySelector("figcaption")).toBeNull();
    expect([figure.style.textAlign, img.style.display, img.style.getPropertyValue("margin-inline")]).toEqual(["", "", ""]);
    expect(addressesSet).toBe(0);
  });

  it("shows a place from a newer version as none", () => {
    expect(imageOf({ src: "https://example.com/a.png", align: "wide" }).parentElement!.style.textAlign).toBe("");
  });
});

describe("arrow keys beside an image", () => {
  const p = (id: string) => ({ id, type: "paragraph", content: [{ text: id }] });
  const image = (id: string) => ({ id, type: "image", attrs: { src: "https://example.com/a.png" } });
  /** Presses keys with the caret at `offset` of `blockId`; returns what is selected after each. */
  function press(blocks: Doc["blocks"], blockId: string, offset: number, ...keys: string[]) {
    const el = document.createElement("div");
    document.body.append(el);
    editor = createTestEditor({ blocks });
    view = mountView(el, editor, { input: "contenteditable" });
    view.focus();
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: { blockId, offset }, head: { blockId, offset } } });
    return keys.map((key) => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      const { selection } = editor;
      return selection.kind === "blocks" ? selection.blockIds.join() : `${selection.head.blockId}:${selection.head.offset}`;
    });
  }

  it("select it, go on to the next one, and leave it for the text on the other side", () => {
    const blocks = [p("aa"), image("i"), image("j"), p("bb")];
    expect(press(blocks, "aa", 2, "ArrowRight", "ArrowRight", "ArrowRight")).toEqual(["i", "j", "bb:0"]);
    view!.destroy();
    expect(press(blocks, "bb", 0, "ArrowLeft", "ArrowUp", "ArrowUp")).toEqual(["j", "i", "aa:2"]);
  });

  it("find it in a quote beside the text", () => {
    expect(press([p("aa"), { id: "q", type: "blockquote", children: [image("i"), p("bb")] }], "aa", 2, "ArrowRight", "ArrowDown")).toEqual(["i", "bb:0"]);
  });

  it("swap in right-to-left text", () => {
    document.body.style.direction = "rtl";
    expect(press([p("aa"), image("i"), p("bb")], "aa", 2, "ArrowRight", "ArrowLeft", "ArrowLeft")).toEqual(["aa:2", "i", "bb:0"]);
    document.body.style.direction = "";
  });

  it("stay the browser's inside the text and beside other blocks", () => {
    expect(press([p("aa"), image("i")], "aa", 1, "ArrowRight")).toEqual(["aa:1"]);
    view!.destroy();
    expect(press([p("aa"), p("bb")], "aa", 2, "ArrowRight")).toEqual(["aa:2"]);
    view!.destroy();
    expect(press([image("i"), p("aa")], "aa", 0, "ArrowLeft", "ArrowLeft")).toEqual(["i", "i"]);
  });
});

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
