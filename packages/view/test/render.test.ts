// @vitest-environment happy-dom
import type { Block, Doc } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";
import { BlockTree, defaultAtomRenderers, defaultBlockRenderers, defaultMarkRenderers } from "../src/render.ts";
import { createTestEditor, paragraphs } from "./editor.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

function mount(doc: Doc, input: "contenteditable" | "editcontext" = "contenteditable") {
  const el = document.createElement("div");
  document.body.append(el);
  const controller = createTestEditor(doc);
  view = mountView(el, controller, { input });
  controller.view = view;
  return { el, controller, view };
}

const richDoc: Doc = {
  blocks: [
    { id: "h", type: "heading", attrs: { level: 2 }, content: [{ text: "Title" }] },
    {
      id: "p",
      type: "paragraph",
      content: [
        { text: "plain " },
        { text: "bold", marks: [{ type: "bold" }] },
        { text: "both", marks: [{ type: "bold" }, { type: "italic" }] },
        { type: "mention", attrs: { id: "u1", label: "ana" } },
        { text: "link", marks: [{ type: "link", attrs: { href: "https://example.com" } }] },
        { type: "hard_break" },
      ],
    },
    { id: "e", type: "paragraph", content: [] },
    {
      id: "ul",
      type: "bullet_list",
      children: [{ id: "li", type: "list_item", children: [{ id: "lp", type: "paragraph", content: [{ text: "item" }] }] }],
    },
    { id: "hr", type: "horizontal_rule" },
    { id: "code", type: "code_block", attrs: { language: "ts" }, content: [{ text: "let a = 1;" }] },
  ],
};

describe("rendering", () => {
  it("renders blocks with their ids and semantic elements", () => {
    const { el } = mount(richDoc);
    expect(el.querySelector('[data-block-id="h"]')?.tagName).toBe("H2");
    expect(el.querySelector('[data-block-id="ul"]')?.tagName).toBe("UL");
    expect(el.querySelector('[data-block-id="li"]')?.tagName).toBe("LI");
    expect(el.querySelector('[data-block-id="lp"]')?.parentElement?.getAttribute("data-block-id")).toBe("li");
    expect(el.querySelector('[data-block-id="code"] > code')?.textContent).toBe("let a = 1;");
    const p = el.querySelector('[data-block-id="p"]')!;
    expect(p.innerHTML).toBe(
      'plain <strong data-mark="bold">bold</strong><strong data-mark="bold"><em data-mark="italic">both</em></strong>' +
        '<span data-atom="mention" contenteditable="false">@ana</span>' +
        '<a href="https://example.com" data-mark="link">link</a><br data-atom="hard_break"><br data-molat-filler="">',
    );
  });

  it("makes atoms and atom blocks non-editable, and gives empty blocks a line filler", () => {
    const { el } = mount(richDoc);
    expect(el.querySelector('[data-block-id="hr"]')?.getAttribute("contenteditable")).toBe("false");
    expect(el.querySelector('[data-block-id="e"]')?.innerHTML).toBe('<br data-molat-filler="">');
  });

  it("marks only top-level blocks for content-visibility", () => {
    const { el } = mount(richDoc);
    expect(el.querySelector('[data-block-id="ul"]')?.classList.contains("molat-top")).toBe(true);
    expect(el.querySelector('[data-block-id="lp"]')?.classList.contains("molat-top")).toBe(false);
  });

  it("re-renders only the block whose content changed", () => {
    const { el, controller } = mount(paragraphs("one", "two", "three"));
    const before = [...el.children];
    const twoText = el.children[1]!.firstChild;
    controller.select({ kind: "text", anchor: { blockId: "p1", offset: 3 }, head: { blockId: "p1", offset: 3 } });
    controller.run("insertText", { text: "!" });
    const after = [...el.children];
    expect(after).toEqual(before);
    expect(el.children[1]!.firstChild).toBe(twoText);
    expect(el.children[0]!.textContent).toBe("one!");
  });

  it("keeps elements when blocks move, and drops removed ones", () => {
    const { el, controller } = mount(paragraphs("a", "b", "c"));
    const [a, b, c] = [...el.children];
    controller.apply({ ops: [{ type: "remove_block", blockId: "p2" }, { type: "move_block", blockId: "p3", parentId: null, index: 0 }], actor: controller.actor });
    expect([...el.children]).toEqual([c, a]);
    expect(b!.isConnected).toBe(false);
  });

  it("removing a block moves none of the blocks after it", () => {
    const { el, controller } = mount(paragraphs("a", "b", "c", "d", "e"));
    const [a, b, c, d, e] = [...el.children];
    const insertBefore = vi.spyOn(el, "insertBefore");
    controller.apply({ ops: [{ type: "remove_block", blockId: "p2" }], actor: controller.actor });
    expect([...el.children]).toEqual([a, c, d, e]);
    expect(b!.isConnected).toBe(false);
    expect(insertBefore).not.toHaveBeenCalled();
  });

  it("rebuilds a block whose type or attrs changed", () => {
    const { el, controller } = mount(richDoc);
    const h = el.querySelector('[data-block-id="h"]');
    controller.apply({ ops: [{ type: "set_block", blockId: "h", attrs: { level: 3 } }], actor: controller.actor });
    const h3 = el.querySelector('[data-block-id="h"]');
    expect(h3?.tagName).toBe("H3");
    expect(h3).not.toBe(h);
  });

  it("updates a nested block without rebuilding its containers", () => {
    const { el, controller } = mount(richDoc);
    const ul = el.querySelector('[data-block-id="ul"]');
    controller.select({ kind: "text", anchor: { blockId: "lp", offset: 4 }, head: { blockId: "lp", offset: 4 } });
    controller.run("insertText", { text: "s" });
    expect(el.querySelector('[data-block-id="ul"]')).toBe(ul);
    expect(el.querySelector('[data-block-id="lp"]')?.textContent).toBe("items");
  });

  it("shows a composition preview in a nested block", () => {
    const el = document.createElement("div");
    const tree = new BlockTree(el, { blocks: defaultBlockRenderers, marks: defaultMarkRenderers, atoms: defaultAtomRenderers }, undefined);
    tree.update(richDoc.blocks);
    tree.update(richDoc.blocks, undefined, { blockId: "lp", composition: { from: 4, to: 4, text: "にほ", marks: [] } });
    expect(el.querySelector('[data-block-id="lp"]')?.innerHTML).toBe('item<span class="molat-composition">にほ</span>');
  });

  it("removes stray DOM the browser inserted", () => {
    const { el, controller } = mount(paragraphs("a"));
    el.append(document.createElement("div"));
    controller.run("insertText", { text: "x" });
    expect(el.children.length).toBe(1);
  });

  it("renders only safe link targets", () => {
    const link = (href: string) => ({ text: "x", marks: [{ type: "link", attrs: { href } }] });
    const { el } = mount({
      blocks: ["javascript:alert(1)", " JaVaScRiPt:alert(1)", "java\tscript:alert(1)", "\u0001javascript:alert(1)", "data:text/html,<b>", "vbscript:x", "https://example.com/a", "mailto:a@b.c", "tel:+1", "/relative", "#top"].map(
        (href, i) => ({ id: `l${i}`, type: "paragraph", content: [link(href)] }),
      ),
    });
    const hrefs = [...el.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([null, null, null, null, null, null, "https://example.com/a", "mailto:a@b.c", "tel:+1", "/relative", "#top"]);
  });

  it("loads only safe image sources", () => {
    const srcs = ["https://example.com/a.png", "/img.png", "data:image/png;base64,AAAA", "javascript:alert(1)", "data:image/svg+xml;base64,PHN2Zz4=", "vbscript:x"];
    const { el } = mount({ blocks: srcs.map((src, i) => ({ id: `i${i}`, type: "image", attrs: { src } })) });
    expect([...el.querySelectorAll("img")].map((img) => img.getAttribute("src"))).toEqual([
      "https://example.com/a.png",
      "/img.png",
      "data:image/png;base64,AAAA",
      null,
      null,
      null,
    ]);
  });

  it("uses custom renderers", () => {
    const el = document.createElement("div");
    document.body.append(el);
    view = mountView(el, createTestEditor(paragraphs("x")), {
      input: "contenteditable",
      blocks: { paragraph: (_b, d) => ({ dom: d.createElement("section") }) },
    });
    expect(el.firstElementChild?.tagName).toBe("SECTION");
  });

  it("returns block and selection rectangles as plain Rects", () => {
    const { view } = mount(paragraphs("hello"));
    const rect = view.rectOf("p1");
    expect(rect).toEqual({ x: expect.any(Number), y: expect.any(Number), width: expect.any(Number), height: expect.any(Number) });
    expect(view.rectOf("missing")).toBeNull();
    expect(view.rectOf({ kind: "text", anchor: { blockId: "p1", offset: 1 }, head: { blockId: "p1", offset: 3 } })).not.toBeNull();
  });
});
