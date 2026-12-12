// The demo wires the elements to the fake controller through a toy editing surface:
// enough DOM ↔ model mapping to type, select and format. The real surface is @molat/view.
import { isTextRun, type Block, type Mark, type Point, type Selection } from "@molat/engine";
import "../src/index.ts";
import { normalizeHref, type MolatLinkPopover } from "../src/index.ts";
import { blockText, findBlock } from "../src/doc-reading.ts";
import { caret, createFakeController } from "../test/fake-controller.ts";

const controller = createFakeController({
  doc: {
    blocks: [
      { id: "b1", type: "heading", attrs: { level: 1 }, content: [{ text: "Release notes" }] },
      {
        id: "b2",
        type: "paragraph",
        content: [
          { text: "Molat's toolbar, menus and popovers are " },
          { text: "custom elements", marks: [{ type: "bold" }] },
          { text: " built on " },
          { text: "ui-sdk", marks: [{ type: "link", attrs: { href: "https://ui-sdk.dev" } }] },
          { text: ". Select some text to format it." },
        ],
      },
      { id: "b3", type: "paragraph", content: [{ text: "Type / at the start of a line to change its block." }] },
      { id: "b4", type: "paragraph", content: [] },
    ],
  },
  selection: caret("b4", 0),
});

const surface = document.querySelector<HTMLElement>("#surface")!;
const links = document.querySelector<MolatLinkPopover>("molat-link-popover")!;

const markTags: Record<string, string> = { bold: "strong", italic: "em", underline: "u", strike: "s", code: "code" };

function renderInline(text: string, marks: readonly Mark[] = []): Node {
  let node: Node = document.createTextNode(text);
  for (const mark of marks) {
    let wrapper: HTMLElement;
    if (mark.type === "link") {
      wrapper = document.createElement("a");
      const href = normalizeHref(String(mark.attrs?.["href"] ?? ""));
      if (href) wrapper.setAttribute("href", href);
    } else {
      wrapper = document.createElement(markTags[mark.type] ?? "span");
    }
    wrapper.append(node);
    node = wrapper;
  }
  return node;
}

function renderBlock(block: Block): HTMLElement {
  const level = Number(block.attrs?.["level"] ?? 1);
  const tag =
    { heading: `h${Math.min(Math.max(level, 1), 3)}`, blockquote: "blockquote", code_block: "pre", horizontal_rule: "hr" }[block.type] ?? "div";
  const element = document.createElement(tag);
  element.dataset.blockId = block.id;
  element.dataset.type = block.type;
  if (block.type === "horizontal_rule" || block.type === "image") {
    element.contentEditable = "false";
    return element;
  }
  for (const inline of block.content ?? []) element.append(isTextRun(inline) ? renderInline(inline.text, inline.marks) : "￼");
  if (!block.content?.length) element.append(document.createElement("br"));
  return element;
}

function render() {
  surface.replaceChildren(...controller.doc.blocks.map(renderBlock));
}

function blockElement(id: string): HTMLElement | null {
  return surface.querySelector(`[data-block-id="${CSS.escape(id)}"]`);
}

function textNodes(element: Node): Text[] {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  return nodes;
}

function toPoint(node: Node, offset: number): Point | null {
  const element = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>("[data-block-id]");
  if (!element || !surface.contains(element)) return null;
  const range = document.createRange();
  range.setStart(element, 0);
  range.setEnd(node, offset);
  return { blockId: element.dataset.blockId!, offset: textNodes(range.cloneContents()).reduce((sum, text) => sum + text.length, 0) };
}

function toDom(point: Point): { node: Node; offset: number } | null {
  const element = blockElement(point.blockId);
  if (!element) return null;
  let remaining = point.offset;
  for (const text of textNodes(element)) {
    if (remaining <= text.length) return { node: text, offset: remaining };
    remaining -= text.length;
  }
  return { node: element, offset: 0 };
}

function domRange(selection: Selection): Range | null {
  if (selection.kind !== "text") return null;
  const anchor = toDom(selection.anchor);
  const head = toDom(selection.head);
  if (!anchor || !head) return null;
  const range = document.createRange();
  range.setStart(anchor.node, anchor.offset);
  range.setEnd(head.node, head.offset);
  if (range.collapsed && (anchor.node !== head.node || anchor.offset !== head.offset)) {
    range.setStart(head.node, head.offset);
    range.setEnd(anchor.node, anchor.offset);
  }
  return range;
}

function showSelection() {
  const selection = controller.selection;
  if (selection.kind !== "text" || document.activeElement !== surface) return;
  const anchor = toDom(selection.anchor);
  const head = toDom(selection.head);
  if (anchor && head) document.getSelection()?.setBaseAndExtent(anchor.node, anchor.offset, head.node, head.offset);
}

controller.rectOf = (target) => {
  const selection = typeof target === "string" ? null : target;
  const range = selection ? domRange(selection) : null;
  let rect = range?.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    const id = typeof target === "string" ? target : target.kind === "text" ? target.head.blockId : target.blockIds[0];
    rect = id ? blockElement(id)?.getBoundingClientRect() : undefined;
    if (rect && selection) rect = new DOMRect(rect.x, rect.y, 0, rect.height);
  }
  return rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
};
controller.focus = () => {
  surface.focus({ preventScroll: true });
  showSelection();
};

document.addEventListener("selectionchange", () => {
  const dom = document.getSelection();
  if (!dom?.anchorNode || !dom.focusNode || !surface.contains(dom.anchorNode)) return;
  const anchor = toPoint(dom.anchorNode, dom.anchorOffset);
  const head = toPoint(dom.focusNode, dom.focusOffset);
  if (!anchor || !head) return;
  const next: Selection = { kind: "text", anchor, head };
  if (JSON.stringify(next) !== JSON.stringify(controller.selection)) controller.select(next);
});

const user = { kind: "user", id: "demo" } as const;

function deleteText(forward: boolean) {
  const selection = controller.selection;
  if (selection.kind !== "text" || selection.anchor.blockId !== selection.head.blockId) return;
  const blockId = selection.head.blockId;
  let from = Math.min(selection.anchor.offset, selection.head.offset);
  let to = Math.max(selection.anchor.offset, selection.head.offset);
  if (from === to) {
    if (forward) to = Math.min(to + 1, blockText(findBlock(controller.doc, blockId)).length);
    else from = Math.max(from - 1, 0);
  }
  if (from === to) return;
  controller.apply({ ops: [{ type: "remove_inline", blockId, offset: from, length: to - from }], actor: user, selectionAfter: caret(blockId, from) });
}

function splitBlock() {
  const selection = controller.selection;
  if (selection.kind !== "text") return;
  const { blockId, offset } = selection.head;
  const block = findBlock(controller.doc, blockId);
  const index = controller.doc.blocks.findIndex((candidate) => candidate.id === blockId);
  const tail = blockText(block).slice(offset);
  const id = `demo-${Date.now()}`;
  controller.apply({
    ops: [
      ...(tail ? [{ type: "remove_inline" as const, blockId, offset, length: tail.length }] : []),
      { type: "insert_block", parentId: null, index: index + 1, block: { id, type: "paragraph", content: tail ? [{ text: tail }] : [] } },
    ],
    actor: user,
    selectionAfter: caret(id, 0),
  });
}

surface.addEventListener("beforeinput", (event) => {
  event.preventDefault();
  if (event.inputType === "insertText" || event.inputType === "insertReplacementText") {
    if (event.data) controller.run("insertText", { text: event.data });
  } else if (event.inputType === "deleteContentBackward") deleteText(false);
  else if (event.inputType === "deleteContentForward") deleteText(true);
  else if (event.inputType === "insertParagraph") splitBlock();
});

const shortcuts: Record<string, () => void> = {
  b: () => controller.run("toggleMark", { type: "bold" }),
  i: () => controller.run("toggleMark", { type: "italic" }),
  u: () => controller.run("toggleMark", { type: "underline" }),
  e: () => controller.run("toggleMark", { type: "code" }),
  k: () => links.edit(),
  z: () => controller.run("undo"),
  Z: () => controller.run("redo"),
  y: () => controller.run("redo"),
};

surface.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.altKey) return;
  const run = shortcuts[event.shiftKey ? event.key.toUpperCase() : event.key.toLowerCase()];
  if (!run) return;
  event.preventDefault();
  run();
});

controller.subscribe((change) => {
  if (change.docChanged) render();
  if (change.docChanged || change.selectionChanged) showSelection();
});

render();
for (const element of document.querySelectorAll<HTMLElement & { controller: unknown }>("molat-toolbar, molat-bubble-menu, molat-link-popover, molat-slash-menu")) {
  element.controller = controller;
}
