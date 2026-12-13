import type { Attrs, Block, BlockId, BlockKind, Inline, InlineAtom, Mark, SchemaSpec } from "@molat/engine";
import { isSafeImageUrl, isSafeLinkUrl, isTextRun } from "@molat/engine";
import { nestingOrder, reviewMarkRenderers } from "./review-marks.ts";
import { gridOf, layoutOf, type TableLayout } from "./table.ts";

/** The DOM of one rendered block. `contentDOM` holds the inlines (text block) or the children (container). */
export interface BlockView {
  readonly dom: HTMLElement;
  readonly contentDOM?: HTMLElement;
  /**
   * Shows new attrs of the same block in place. Return true when done; without it (or on false)
   * the block is rebuilt. Lets a custom element keep its state, e.g. a playing video.
   */
  readonly update?: (block: Block) => boolean;
}

export type BlockRenderer = (block: Block, document: Document) => BlockView;
/** Returns the element that wraps text carrying this mark. */
export type MarkRenderer = (mark: Mark, document: Document) => HTMLElement;
/** Returns the element shown for an inline atom. It is made non-editable by the view. */
export type AtomRenderer = (atom: InlineAtom, document: Document) => HTMLElement;

export interface Renderers {
  readonly blocks: Readonly<Record<string, BlockRenderer>>;
  readonly marks: Readonly<Record<string, MarkRenderer>>;
  readonly atoms: Readonly<Record<string, AtomRenderer>>;
}

/** Text being composed by an input method, shown in place of `from..to` of a block until it is committed. */
export interface CompositionPreview {
  readonly from: number;
  readonly to: number;
  readonly text: string;
  readonly marks: readonly Mark[];
}

/** One block as it is on screen. */
export interface RenderedBlock {
  block: Block;
  readonly kind: BlockKind;
  readonly dom: HTMLElement;
  readonly contentDOM: HTMLElement;
  readonly update?: (block: Block) => boolean;
}

export const ATOM_ATTR = "data-atom";
export const FILLER_ATTR = "data-molat-filler";
export const BLOCK_ATTR = "data-block-id";
/** Set on a block or inline atom whose type neither the schema nor any renderer knows: it is shown read-only. */
export const UNKNOWN_BLOCK_ATTR = "data-molat-unknown";
/** At most this much of an unknown type name is shown (names come from untrusted documents). */
export const MAX_SHOWN_TYPE_LENGTH = 60;
/** At most this much of an unknown block's text is shown in its placeholder. */
export const MAX_SHOWN_TEXT_LENGTH = 300;
/** Set on a placeholder cell drawn where a table's grid has empty slots (a row and a column inserted at once). */
export const GAP_ATTR = "data-molat-gap";
/** Widest a column is drawn, in CSS pixels (as `setColumnWidth` allows). */
const MAX_COLUMN_WIDTH = 100_000;
const ALIGNMENTS: ReadonlySet<string> = new Set(["left", "center", "right"]);
/** Stands for an inline atom in the flat text of a block (one UTF-16 unit, like the atom's length). */
export const ATOM_CHAR = "￼";

const TEXT_BLOCK_TYPES = new Set(["paragraph", "heading", "code_block"]);

/** Whether a block holds text, other blocks, or nothing. Uses the schema when given, else the block's shape. */
export function blockKind(block: Block, schema: SchemaSpec | undefined): BlockKind {
  const kind = schema && Object.hasOwn(schema.blocks, block.type) ? schema.blocks[block.type]?.kind : undefined;
  if (kind) return kind;
  if (block.content !== undefined || TEXT_BLOCK_TYPES.has(block.type)) return "text";
  if (block.children !== undefined) return "container";
  return "atom";
}

function element<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K): HTMLElementTagNameMap[K] {
  return doc.createElement(tag);
}

function headingLevel(attrs: Attrs | undefined): 1 | 2 | 3 | 4 | 5 | 6 {
  const level = Number(attrs?.level ?? 1);
  return (level >= 1 && level <= 6 ? Math.floor(level) : 1) as 1 | 2 | 3 | 4 | 5 | 6;
}

function nonEditable<T extends HTMLElement>(el: T): T {
  el.contentEditable = "false";
  return el;
}

export const defaultBlockRenderers: Readonly<Record<string, BlockRenderer>> = {
  paragraph: (_b, d) => ({ dom: element(d, "p") }),
  heading: (b, d) => ({ dom: element(d, `h${headingLevel(b.attrs)}`) }),
  blockquote: (_b, d) => ({ dom: element(d, "blockquote") }),
  bullet_list: (_b, d) => ({ dom: element(d, "ul") }),
  ordered_list: (b, d) => {
    const ol = element(d, "ol");
    if (typeof b.attrs?.start === "number" && b.attrs.start !== 1) ol.start = b.attrs.start;
    return { dom: ol };
  },
  list_item: (_b, d) => ({ dom: element(d, "li") }),
  task_list: (_b, d) => {
    const ul = element(d, "ul");
    ul.dataset.taskList = "";
    return { dom: ul };
  },
  task_item: (b, d) => {
    const li = element(d, "li");
    const box = nonEditable(element(d, "input"));
    box.type = "checkbox";
    box.checked = b.attrs?.checked === true;
    box.disabled = true;
    const body = element(d, "div");
    li.append(box, body);
    return { dom: li, contentDOM: body };
  },
  code_block: (b, d) => {
    const pre = element(d, "pre");
    const code = element(d, "code");
    if (typeof b.attrs?.language === "string") code.dataset.language = b.attrs.language;
    pre.append(code);
    return { dom: pre, contentDOM: code };
  },
  horizontal_rule: (_b, d) => ({ dom: nonEditable(element(d, "hr")) }),
  // A table's children are laid out by BlockTree from its grid: caption, columns, then rows.
  table: (_b, d) => {
    const wrapper = element(d, "div");
    wrapper.className = "molat-table";
    const table = element(d, "table");
    wrapper.append(table);
    return { dom: wrapper, contentDOM: table };
  },
  table_caption: (_b, d) => ({ dom: element(d, "caption") }),
  table_column: (b, d) => {
    const col = element(d, "col");
    const width = b.attrs?.width;
    if (typeof width === "number" && Number.isFinite(width) && width > 0) col.style.width = `${Math.min(width, MAX_COLUMN_WIDTH)}px`;
    return { dom: col };
  },
  table_row: (_b, d) => ({ dom: element(d, "tr") }),
  table_cell: (_b, d) => ({ dom: element(d, "td") }),
  table_header: (_b, d) => ({ dom: element(d, "th") }),
  image: (b, d) => {
    const figure = nonEditable(element(d, "figure"));
    const img = element(d, "img");
    // Same rule as every other reader and renderer: no script or SVG data URLs.
    if (typeof b.attrs?.src === "string" && isSafeImageUrl(b.attrs.src)) img.setAttribute("src", b.attrs.src);
    img.alt = typeof b.attrs?.alt === "string" ? b.attrs.alt : "";
    if (typeof b.attrs?.width === "number") img.width = b.attrs.width;
    if (typeof b.attrs?.height === "number") img.height = b.attrs.height;
    // With its size known, the image's space is held before it loads, so nothing below it moves.
    const { width, height } = b.attrs ?? {};
    if (typeof width === "number" && typeof height === "number" && width > 0 && height > 0) img.style.setProperty("aspect-ratio", `auto ${width} / ${height}`);
    figure.append(img);
    return { dom: figure };
  },
};

export const defaultMarkRenderers: Readonly<Record<string, MarkRenderer>> = {
  bold: (_m, d) => element(d, "strong"),
  italic: (_m, d) => element(d, "em"),
  underline: (_m, d) => element(d, "u"),
  strike: (_m, d) => element(d, "s"),
  code: (_m, d) => element(d, "code"),
  link: (m, d) => {
    const a = element(d, "a");
    // A link from a collaborator, an agent or a paste must not run script when activated.
    if (typeof m.attrs?.href === "string" && isSafeLinkUrl(m.attrs.href)) a.setAttribute("href", m.attrs.href);
    return a;
  },
  highlight: (m, d) => {
    const mark = element(d, "mark");
    if (typeof m.attrs?.color === "string") mark.style.backgroundColor = m.attrs.color;
    return mark;
  },
  subscript: (_m, d) => element(d, "sub"),
  superscript: (_m, d) => element(d, "sup"),
  ...reviewMarkRenderers,
};

export const defaultAtomRenderers: Readonly<Record<string, AtomRenderer>> = {
  hard_break: (_a, d) => element(d, "br"),
  mention: (a, d) => {
    const span = element(d, "span");
    span.textContent = `@${typeof a.attrs?.label === "string" ? a.attrs.label : String(a.attrs?.id ?? "")}`;
    return span;
  },
};

function renderMark(mark: Mark, doc: Document, renderers: Renderers): HTMLElement {
  const el = (Object.hasOwn(renderers.marks, mark.type) ? renderers.marks[mark.type] : undefined)?.(mark, doc) ?? element(doc, "span");
  el.dataset.mark = mark.type;
  return el;
}

function wrapInMarks(node: Node, marks: readonly Mark[] | undefined, doc: Document, renderers: Renderers): Node {
  let wrapped = node;
  const ordered = marks ? nestingOrder(marks) : [];
  for (let i = ordered.length - 1; i >= 0; i--) {
    const el = renderMark(ordered[i]!, doc, renderers);
    el.append(wrapped);
    wrapped = el;
  }
  return wrapped;
}

function renderAtom(atom: InlineAtom, doc: Document, renderers: Renderers, schema: SchemaSpec | undefined): HTMLElement {
  const el = (Object.hasOwn(renderers.atoms, atom.type) ? renderers.atoms[atom.type] : undefined)?.(atom, doc) ?? unknownAtomView(atom, doc, schema);
  el.setAttribute(ATOM_ATTR, atom.type);
  if (el.tagName !== "BR") el.contentEditable = "false";
  return el;
}

/** An atom no renderer knows: an empty span, or, when the schema doesn't know it either, a chip with its type. */
function unknownAtomView(atom: InlineAtom, doc: Document, schema: SchemaSpec | undefined): HTMLElement {
  const span = element(doc, "span");
  if (!schema || Object.hasOwn(schema.atoms, atom.type)) return span;
  span.setAttribute(UNKNOWN_BLOCK_ATTR, "");
  span.className = "molat-unknown-atom";
  span.textContent = shownText(atom.type, MAX_SHOWN_TYPE_LENGTH);
  return span;
}

/** Length of an inline in units: text in UTF-16 code units, an atom as 1. */
export function inlineLength(inline: Inline): number {
  return isTextRun(inline) ? inline.text.length : 1;
}

/** The flat text of a text block, with each atom as ATOM_CHAR. Offsets in it equal Point offsets. */
export function blockText(block: Block): string {
  let text = "";
  for (const inline of block.content ?? []) text += isTextRun(inline) ? inline.text : ATOM_CHAR;
  return text;
}

/** The inlines covering `from..to` of a list, splitting text runs at the edges. */
export function sliceInlines(inlines: readonly Inline[], from: number, to: number): Inline[] {
  const out: Inline[] = [];
  let pos = 0;
  for (const inline of inlines) {
    const len = inlineLength(inline);
    const start = Math.max(from, pos);
    const end = Math.min(to, pos + len);
    if (start < end) {
      if (isTextRun(inline)) out.push({ ...inline, text: inline.text.slice(start - pos, end - pos) });
      else out.push(inline);
    }
    pos += len;
  }
  return out;
}

/** Replaces the children of `target` with the DOM for `inlines`, plus a line filler where the browser needs one. */
export function renderInlines(
  target: HTMLElement,
  inlines: readonly Inline[],
  renderers: Renderers,
  composition?: CompositionPreview,
  schema?: SchemaSpec,
): void {
  const doc = target.ownerDocument;
  const fragment = doc.createDocumentFragment();
  const appendInlines = (list: readonly Inline[]) => {
    for (const inline of list) {
      if (isTextRun(inline)) {
        if (inline.text) fragment.append(wrapInMarks(doc.createTextNode(inline.text), inline.marks, doc, renderers));
      } else {
        fragment.append(wrapInMarks(renderAtom(inline, doc, renderers, schema), inline.marks, doc, renderers));
      }
    }
  };
  let last: Inline | undefined = inlines[inlines.length - 1];
  if (composition) {
    const total = inlines.reduce((n, i) => n + inlineLength(i), 0);
    const after = sliceInlines(inlines, composition.to, total);
    appendInlines(sliceInlines(inlines, 0, composition.from));
    if (composition.text) {
      const span = element(doc, "span");
      span.className = "molat-composition";
      span.append(composition.text);
      fragment.append(wrapInMarks(span, composition.marks, doc, renderers));
    }
    appendInlines(after);
    last = after.length ? after[after.length - 1] : composition.text ? { text: composition.text } : sliceInlines(inlines, 0, composition.from).pop();
  } else {
    appendInlines(inlines);
  }
  // An empty line, or a line ending in an atom, collapses or traps the caret without a trailing <br>.
  if (!last || !isTextRun(last) || !last.text) {
    const filler = element(doc, "br");
    filler.setAttribute(FILLER_ATTR, "");
    fragment.append(filler);
  }
  target.replaceChildren(fragment);
}

/** Creates the DOM for a block, without its children (the caller reconciles those). */
export function createBlockView(block: Block, kind: BlockKind, renderers: Renderers, doc: Document, schema?: SchemaSpec): RenderedBlock {
  const renderer = Object.hasOwn(renderers.blocks, block.type) ? renderers.blocks[block.type] : undefined;
  const view = renderer?.(block, doc) ?? unknownBlockView(block, doc, schema);
  const { dom } = view;
  dom.setAttribute(BLOCK_ATTR, block.id);
  dom.dataset.type = block.type;
  if (kind === "atom") dom.contentEditable = "false";
  return { block, kind, dom, contentDOM: view.contentDOM ?? dom, ...(view.update ? { update: view.update } : {}) };
}

/** Whether a block is of a type neither the schema nor any renderer knows. Such a block is shown as a read-only placeholder. */
function isUnknownBlock(block: Block, renderers: Renderers, schema: SchemaSpec | undefined): boolean {
  return !!schema && !Object.hasOwn(schema.blocks, block.type) && !Object.hasOwn(renderers.blocks, block.type);
}

/**
 * A block nothing here knows how to show (from a newer client, or a custom block this app hasn't
 * defined): kept in the document and shown read-only, as one whole block, with its type and the
 * start of its text, so it is never lost.
 */
function unknownBlockView(block: Block, doc: Document, schema: SchemaSpec | undefined): BlockView {
  const dom = element(doc, "div");
  if (!schema || Object.hasOwn(schema.blocks, block.type)) return { dom };
  dom.setAttribute(UNKNOWN_BLOCK_ATTR, "");
  const label = element(doc, "span");
  label.className = "molat-unknown-type";
  label.textContent = `Unsupported block: ${shownText(block.type, MAX_SHOWN_TYPE_LENGTH)}`;
  dom.append(label);
  const text = textPreview(block, MAX_SHOWN_TEXT_LENGTH);
  if (text) {
    const body = element(doc, "span");
    body.className = "molat-unknown-text";
    body.textContent = text;
    dom.append(body);
  }
  return { dom };
}

/** `text` cut to at most `max` characters, with an ellipsis when cut. */
function shownText(text: unknown, max: number): string {
  const full = String(text);
  if (full.length <= max) return full;
  let end = max;
  // Don't leave half of a surrogate pair behind.
  const last = full.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${full.slice(0, end)}…`;
}

/**
 * The start of the text in a block and the blocks inside it, at most `max` characters (then an
 * ellipsis). Stops reading once it has enough, and doesn't trust the block's shape.
 */
function textPreview(block: Block, max: number): string {
  let text = "";
  const pending: unknown[] = [block];
  while (pending.length > 0 && text.length <= max) {
    const current = pending.pop();
    if (typeof current !== "object" || current === null) continue;
    const { content, children } = current as { content?: unknown; children?: unknown };
    if (Array.isArray(content)) {
      // Text from separate blocks reads as separate words.
      let needsSpace = text !== "" && !/\s$/.test(text);
      for (const inline of content) {
        if (text.length > max) break;
        const run = (inline as { text?: unknown } | null)?.text;
        if (typeof run !== "string" || run === "") continue;
        if (needsSpace) text += " ";
        needsSpace = false;
        // At least one character past a separator, so text cut there still gets its ellipsis.
        text += run.slice(0, Math.max(1, max + 1 - text.length));
      }
    }
    if (Array.isArray(children)) for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
  }
  return shownText(text.trim(), max);
}

/** Sets a <td>/<th>'s spans; other elements (a custom renderer's) are left alone. */
function setCellSpans(el: HTMLElement, rowspan: number, colspan: number): void {
  if (el.tagName !== "TD" && el.tagName !== "TH") return;
  const cell = el as HTMLTableCellElement;
  if (cell.rowSpan !== rowspan) cell.rowSpan = rowspan;
  if (cell.colSpan !== colspan) cell.colSpan = colspan;
}

export function sameAttrs(a: Attrs | undefined, b: Attrs | undefined): boolean {
  if (a === b) return true;
  return JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});
}

/**
 * Keeps a DOM tree in step with a list of blocks. Only blocks that changed (by id and object identity)
 * are touched; unchanged blocks keep their elements, so selection and IME state in them survive.
 */
export class BlockTree {
  readonly #rendered = new Map<BlockId, RenderedBlock>();
  readonly #root: HTMLElement;
  readonly #renderers: Renderers;
  readonly #schema: SchemaSpec | undefined;
  #blocks: readonly Block[] | undefined;
  /** The colgroup and tbody of each rendered <table>. */
  readonly #tableParts = new WeakMap<HTMLElement, { readonly colgroup: HTMLElement; readonly tbody: HTMLElement }>();
  /** Blocks re-rendered by the last `update`, for tests and the composition guard. */
  lastRendered: BlockId[] = [];

  constructor(root: HTMLElement, renderers: Renderers, schema: SchemaSpec | undefined) {
    this.#root = root;
    this.#renderers = renderers;
    this.#schema = schema;
  }

  /** Forgets every rendered block, so the next `update` builds the whole DOM afresh. */
  reset(): void {
    this.#rendered.clear();
    this.#blocks = undefined;
    this.#root.replaceChildren();
  }

  get(id: BlockId): RenderedBlock | undefined {
    return this.#rendered.get(id);
  }

  /**
   * Renders `blocks` into the root. Blocks in `force` are rebuilt even if unchanged; `preview` shows
   * a composition in one block without touching the document.
   */
  update(
    blocks: readonly Block[],
    force: ReadonlySet<BlockId> = new Set(),
    preview?: { blockId: BlockId; composition: CompositionPreview },
  ): void {
    this.lastRendered = [];
    if (blocks === this.#blocks && force.size === 0 && !preview) return;
    const dropped: RenderedBlock[] = [];
    this.#reconcile(this.#root, blocks, true, force, preview, dropped);
    this.#blocks = blocks;
    for (const entry of dropped) {
      if (!entry.dom.isConnected || !this.#root.contains(entry.dom)) this.#forget(entry);
    }
  }

  #forget(entry: RenderedBlock): void {
    if (this.#rendered.get(entry.block.id) === entry) this.#rendered.delete(entry.block.id);
    for (const child of entry.block.children ?? []) {
      const childEntry = this.#rendered.get(child.id);
      if (childEntry && !this.#root.contains(childEntry.dom)) this.#forget(childEntry);
    }
  }

  #reconcile(
    parent: HTMLElement,
    blocks: readonly Block[],
    isTopLevel: boolean,
    force: ReadonlySet<BlockId>,
    preview: { blockId: BlockId; composition: CompositionPreview } | undefined,
    dropped: RenderedBlock[],
  ): void {
    const wanted: HTMLElement[] = [];
    for (const block of blocks) wanted.push(this.#renderBlock(block, force, preview, dropped).dom);
    for (const el of wanted) el.classList.toggle("molat-top", isTopLevel);
    this.#place(parent, wanted, dropped);
  }

  /**
   * Places `wanted` as the children of `parent`, in order, moving only those out of place, then
   * drops the rest (including anything the browser inserted on its own). A child that is not wanted
   * is dropped where it stands, so removing one block doesn't move every block after it.
   */
  #place(parent: HTMLElement, wanted: readonly HTMLElement[], dropped: RenderedBlock[]): void {
    let isWanted: Set<Node> | undefined;
    let cursor: ChildNode | null = parent.firstChild;
    for (const el of wanted) {
      if (cursor !== el) {
        isWanted ??= new Set(wanted);
        while (cursor && cursor !== el && !isWanted.has(cursor)) cursor = this.#drop(cursor, dropped);
      }
      if (cursor === el) cursor = el.nextSibling;
      else parent.insertBefore(el, cursor);
    }
    while (cursor) cursor = this.#drop(cursor, dropped);
  }

  /** Removes a child that is no longer wanted and returns the sibling that followed it. */
  #drop(child: ChildNode, dropped: RenderedBlock[]): ChildNode | null {
    const next = child.nextSibling;
    const id = child.nodeType === 1 ? (child as Element).getAttribute(BLOCK_ATTR) : null;
    const entry = id ? this.#rendered.get(id) : undefined;
    if (entry && entry.dom === child) dropped.push(entry);
    child.remove();
    return next;
  }

  #renderBlock(
    block: Block,
    force: ReadonlySet<BlockId>,
    preview: { blockId: BlockId; composition: CompositionPreview } | undefined,
    dropped: RenderedBlock[],
    walksChildren = true,
  ): RenderedBlock {
    let entry = this.#rendered.get(block.id);
    const isForced = force.has(block.id) || preview?.blockId === block.id;
    // A container must be walked when anything inside it may be forced or previewed.
    const mustWalk = entry?.kind === "container" && (force.size > 0 || preview !== undefined);
    if (entry && entry.block === block && !isForced && !mustWalk) return entry;
    const isUnknown = isUnknownBlock(block, this.#renderers, this.#schema);
    // Shown as one whole block: selected, moved and deleted as a whole, never edited inside.
    const kind = isUnknown ? "atom" : blockKind(block, this.#schema);
    const isSameShape = !!entry && entry.kind === kind && entry.block.type === block.type;
    const attrsChanged = !!entry && !sameAttrs(entry.block.attrs, block.attrs);
    if (entry && isSameShape && attrsChanged && entry.update?.(block)) {
      // Updated in place: the element keeps its state; only the content below may need drawing.
      this.lastRendered.push(block.id);
      if (kind === "text" && (entry.block.content !== block.content || isForced)) {
        renderInlines(entry.contentDOM, block.content ?? [], this.#renderers, this.#previewFor(block, preview), this.#schema);
      }
    } else if (!entry || !isSameShape || attrsChanged || isUnknown) {
      // A placeholder shows the block's text, so it is rebuilt whenever the block changes (a remote edit).
      if (entry) dropped.push(entry);
      entry = createBlockView(block, kind, this.#renderers, this.#root.ownerDocument, this.#schema);
      this.#rendered.set(block.id, entry);
      this.lastRendered.push(block.id);
      if (kind === "text") renderInlines(entry.contentDOM, block.content ?? [], this.#renderers, this.#previewFor(block, preview), this.#schema);
    } else if (kind === "text") {
      if (entry.block.content !== block.content || isForced) {
        renderInlines(entry.contentDOM, block.content ?? [], this.#renderers, this.#previewFor(block, preview), this.#schema);
        this.lastRendered.push(block.id);
      }
    }
    entry.block = block;
    if (kind === "container" && walksChildren) {
      if (block.type === "table" && entry.contentDOM.tagName === "TABLE") this.#layoutTable(entry.contentDOM, block, force, preview, dropped);
      else this.#reconcile(entry.contentDOM, block.children ?? [], false, force, preview, dropped);
    }
    return entry;
  }

  /**
   * Lays a table's children out as HTML wants them: the caption first, columns in a <colgroup>,
   * rows in a <tbody>. Anything else the table holds (a second caption) is kept, hidden, so it
   * isn't lost. When the grid can't be read (too_large), rows and cells are drawn without spans.
   */
  #layoutTable(
    table: HTMLElement,
    block: Block,
    force: ReadonlySet<BlockId>,
    preview: { blockId: BlockId; composition: CompositionPreview } | undefined,
    dropped: RenderedBlock[],
  ): void {
    let parts = this.#tableParts.get(table);
    if (!parts) {
      const doc = table.ownerDocument;
      parts = { colgroup: element(doc, "colgroup"), tbody: element(doc, "tbody") };
      this.#tableParts.set(table, parts);
    }
    const grid = gridOf(block);
    const layout = grid.ok ? layoutOf(grid.value) : null;
    let caption: HTMLElement | null = null;
    const columns: HTMLElement[] = [];
    const rows: HTMLElement[] = [];
    const hidden: HTMLElement[] = [];
    for (const child of block.children ?? []) {
      const isRow = child.type === "table_row";
      const entry = this.#renderBlock(child, force, preview, dropped, !isRow);
      let isShown = true;
      if (isRow) {
        this.#layoutRow(entry, child, layout, force, preview, dropped);
        rows.push(entry.dom);
      } else if (child.type === "table_column") columns.push(entry.dom);
      else if (child.type === "table_caption" && caption === null) caption = entry.dom;
      else {
        isShown = false;
        hidden.push(entry.dom);
      }
      if (entry.dom.hidden === isShown) entry.dom.hidden = !isShown;
    }
    this.#place(parts.colgroup, columns, dropped);
    this.#place(parts.tbody, [...rows, ...hidden], dropped);
    this.#place(table, caption ? [caption, parts.colgroup, parts.tbody] : [parts.colgroup, parts.tbody], dropped);
  }

  /**
   * Lays out one row from the grid: shown cells in column order with their (clipped) spans, a
   * placeholder for each run of gaps, and cells the grid doesn't show (an orphan, an overlap)
   * hidden at the end, kept until repair moves their content.
   */
  #layoutRow(
    entry: RenderedBlock,
    row: Block,
    layout: TableLayout | null,
    force: ReadonlySet<BlockId>,
    preview: { blockId: BlockId; composition: CompositionPreview } | undefined,
    dropped: RenderedBlock[],
  ): void {
    const tr = entry.contentDOM;
    const r = layout?.rowIndex.get(row.id);
    const isHeaderRow = row.attrs?.header === true;
    const placed: { column: number; el: HTMLElement }[] = [];
    const hidden: HTMLElement[] = [];
    for (const child of row.children ?? []) {
      const cell = this.#renderBlock(child, force, preview, dropped).dom;
      if (!layout) {
        setCellSpans(cell, 1, 1);
        if (cell.hidden) cell.hidden = false;
        placed.push({ column: placed.length, el: cell });
        continue;
      }
      const place = layout.grid.placeOfCell(child.id);
      if (!place || place.row !== r) {
        if (!cell.hidden) cell.hidden = true;
        hidden.push(cell);
        continue;
      }
      if (cell.hidden) cell.hidden = false;
      setCellSpans(cell, place.rowspan, place.colspan);
      const column = layout.grid.columns[place.column];
      const align = column?.attrs?.align;
      const textAlign = typeof align === "string" && ALIGNMENTS.has(align) ? align : "";
      if (cell.style.textAlign !== textAlign) cell.style.textAlign = textAlign;
      if (cell.tagName === "TH") {
        const scope = isHeaderRow ? "col" : column?.attrs?.header === true ? "row" : "";
        if (scope) cell.setAttribute("scope", scope);
        else cell.removeAttribute("scope");
      }
      placed.push({ column: place.column, el: cell });
    }
    if (layout && r !== undefined) {
      const spare = [...tr.children].filter((el): el is HTMLElement => el.hasAttribute(GAP_ATTR));
      let next = 0;
      for (const run of layout.gaps.get(r) ?? []) {
        let gap = spare[next++];
        if (!gap) {
          gap = element(tr.ownerDocument, "td");
          gap.setAttribute(GAP_ATTR, "");
          gap.contentEditable = "false";
        }
        setCellSpans(gap, 1, run.span);
        placed.push({ column: run.column, el: gap });
      }
    }
    placed.sort((a, b) => a.column - b.column);
    this.#place(tr, [...placed.map((item) => item.el), ...hidden], dropped);
  }

  #previewFor(
    block: Block,
    preview: { blockId: BlockId; composition: CompositionPreview } | undefined,
  ): CompositionPreview | undefined {
    return preview?.blockId === block.id ? preview.composition : undefined;
  }
}
