// @vitest-environment happy-dom
import { applyOperation, defaultSchema, type Block, type Doc, type Operation } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { mountView, type EditorView } from "../src/index.ts";
import { BLOCK_ATTR, BlockTree, defaultAtomRenderers, defaultBlockRenderers, defaultMarkRenderers } from "../src/render.ts";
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
        '<span data-atom="mention" data-attrs="{&quot;id&quot;:&quot;u1&quot;,&quot;label&quot;:&quot;ana&quot;}" contenteditable="false">@ana</span>' +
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

const para = (id: string): Block => ({ id, type: "paragraph", content: [{ text: id }] });
const itemOf = (id: string, ...children: Block[]): Block => ({ id, type: "list_item", children });
const cellOf = (id: string, column: string, ...children: Block[]): Block => ({ id, type: "table_cell", attrs: { column }, children });

/** Ids in depth-first order: the order the rendered `[data-block-id]` elements must have. */
function depthFirstIds(blocks: readonly Block[], out: string[] = []): string[] {
  for (const block of blocks) {
    out.push(block.id);
    if (block.children) depthFirstIds(block.children, out);
  }
  return out;
}

const renderedIds = (el: Element) => [...el.querySelectorAll(`[${BLOCK_ATTR}]`)].map((node) => node.getAttribute(BLOCK_ATTR));

describe("block order after moves", () => {
  it("moves a block down without disturbing the others", () => {
    const { el, controller } = mount(paragraphs("a", "b", "c"));
    const [a, b, c] = [...el.children];
    controller.apply({ ops: [{ type: "move_block", blockId: "p1", parentId: null, index: 2 }], actor: controller.actor });
    expect([...el.children]).toEqual([b, c, a]);
    expect(renderedIds(el)).toEqual(["p2", "p3", "p1"]);
  });

  it("moves a paragraph out of a list item to the top level, before the list", () => {
    const doc: Doc = {
      blocks: [
        { id: "ul", type: "bullet_list", children: [{ id: "li", type: "list_item", children: [para("x"), para("y")] }] },
        para("tail"),
      ],
    };
    const { el, controller } = mount(doc);
    const [ul, tail] = [...el.children];
    const y = el.querySelector(`[${BLOCK_ATTR}="y"]`)!;
    const li = el.querySelector(`[${BLOCK_ATTR}="li"]`)!;
    const result = controller.apply({ ops: [{ type: "move_block", blockId: "y", parentId: null, index: 0 }], actor: controller.actor });
    expect(result.ok).toBe(true);
    expect([...el.children]).toEqual([y, ul, tail]);
    expect(el.querySelector(`[${BLOCK_ATTR}="li"]`)).toBe(li);
    expect([...li.children].map((child) => child.getAttribute(BLOCK_ATTR))).toEqual(["x"]);
    expect(renderedIds(el)).toEqual(["y", "ul", "li", "x", "tail"]);
  });
});

/** A small seeded generator, so a failing seed reproduces exactly. */
function randomFrom(seed: number) {
  let state = seed >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
  return {
    int: (max: number) => Math.floor(next() * (max + 1)),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
  };
}

/** A nested doc: lists in lists, a quote, a table with cells, and loose paragraphs. */
function nestedDoc(): Doc {
  return {
    blocks: [
      para("a"),
      {
        id: "ul",
        type: "bullet_list",
        children: [
          { id: "li1", type: "list_item", children: [para("b"), { id: "ul2", type: "ordered_list", children: [{ id: "li2", type: "list_item", children: [para("c")] }] }] },
          { id: "li3", type: "list_item", children: [para("d")] },
        ],
      },
      { id: "q", type: "blockquote", children: [para("e"), para("f")] },
      para("g"),
      {
        id: "t",
        type: "table",
        children: [
          { id: "c0", type: "table_column" },
          { id: "c1", type: "table_column" },
          { id: "r0", type: "table_row", children: [cellOf("x0", "c0", para("h")), cellOf("x1", "c1", para("i"))] },
          { id: "r1", type: "table_row", children: [cellOf("x2", "c0", para("j")), cellOf("x3", "c1", para("k"))] },
        ],
      },
      para("l"),
    ],
  };
}

const tablePartTypes = new Set(["table", "table_column", "table_row", "table_caption", "table_cell", "table_header"]);

function flatten(blocks: readonly Block[], out: Block[] = []): Block[] {
  for (const block of blocks) {
    out.push(block);
    if (block.children) flatten(block.children, out);
  }
  return out;
}

/**
 * Up to `count` random insert, remove and move operations, each checked against the engine on a
 * working copy so the whole list is valid in order. Moves go anywhere a block may sit: the top
 * level, lists, list items, quotes and table cells. A list takes only items.
 */
function randomOperations(random: ReturnType<typeof randomFrom>, doc: Doc, count: number, nextId: () => string): Operation[] {
  const ops: Operation[] = [];
  let working = doc;
  for (let attempt = 0; attempt < count * 4 && ops.length < count; attempt++) {
    const blocks = flatten(working.blocks);
    const containers = blocks.filter((block) => ["bullet_list", "ordered_list", "list_item", "blockquote", "table_cell"].includes(block.type));
    const movable = blocks.filter((block) => !tablePartTypes.has(block.type));
    const parent = random.pick<Block | null>([null, null, ...containers]);
    const index = random.int(parent ? (parent.children?.length ?? 0) : working.blocks.length);
    const isList = parent?.type === "bullet_list" || parent?.type === "ordered_list";
    const kind = random.pick(["insert", "move", "move", "remove"] as const);
    const candidates = kind === "move" ? movable.filter((block) => (block.type === "list_item") === isList) : movable;
    if (kind !== "insert" && candidates.length === 0) continue;
    let op: Operation;
    if (kind === "insert") op = { type: "insert_block", parentId: parent?.id ?? null, index, block: isList ? itemOf(nextId(), para(nextId())) : para(nextId()) };
    else if (kind === "remove") op = { type: "remove_block", blockId: random.pick(candidates).id };
    else op = { type: "move_block", blockId: random.pick(candidates).id, parentId: parent?.id ?? null, index };
    const applied = applyOperation(working, op, defaultSchema);
    if (!applied.ok) continue;
    working = applied.value.doc;
    ops.push(op);
  }
  return ops;
}

describe("block order under random edits", () => {
  const runs = propertyRuns();
  const perBatch = 40;
  for (let first = 0; first < runs; first += perBatch) {
    it(`keeps rendered order, elements and no stray nodes (runs ${first + 1} to ${Math.min(runs, first + perBatch)})`, () => {
      for (let run = first; run < Math.min(runs, first + perBatch); run++) {
        const seed = run + 1;
        const random = randomFrom(seed * 2654435761);
        let counter = 0;
        const { el, controller, view: mounted } = mount(nestedDoc());
        for (let step = 0; step < 4; step++) {
          const label = `seed ${seed}, transaction ${step + 1}`;
          const before = new Map([...el.querySelectorAll(`[${BLOCK_ATTR}]`)].map((node) => [node.getAttribute(BLOCK_ATTR)!, node]));
          const ops = randomOperations(random, controller.doc, 1 + random.int(3), () => `n${++counter}`);
          const result = controller.apply({ ops, actor: controller.actor });
          if (!result.ok) continue;
          const expected = depthFirstIds(controller.doc.blocks);
          expect(renderedIds(el), label).toEqual(expected);
          // Every container holds only block elements: nothing the render left behind.
          for (const node of el.querySelectorAll("ul, ol, blockquote, li, td, th")) {
            for (const child of node.children) if (!child.hasAttribute("data-molat-filler")) expect(child.hasAttribute(BLOCK_ATTR), `${label}: stray <${child.tagName}> in <${node.tagName}>`).toBe(true);
          }
          for (const child of el.children) expect(child.hasAttribute(BLOCK_ATTR), `${label}: stray top-level <${child.tagName}>`).toBe(true);
          // A block that survives keeps its element, whichever parent it moved to.
          for (const id of expected) {
            const was = before.get(id);
            if (was) expect(el.querySelector(`[${BLOCK_ATTR}="${id}"]`), `${label}: ${id}`).toBe(was);
          }
        }
        mounted.destroy();
        view = undefined;
        document.body.replaceChildren();
      }
    });
  }
});
