// What the document readers share: blocks under construction, run formatting as marks, table cells as a table, and images.
import type { BlockId, Inline, JsonValue, Mark, TextRun } from "@molat/engine";
import { isTextRun } from "@molat/engine";
import { mimeOfExtension } from "./image.ts";
import { isExportableHref } from "./url.ts";
import type { XmlElement } from "./xml.ts";

export type MutableBlock = { id: BlockId; type: string; attrs?: Record<string, JsonValue>; content?: Inline[]; children?: MutableBlock[] };

export const isElement = (node: XmlElement | string): node is XmlElement => typeof node !== "string";

/** Makes short random ids, each one new. */
export function randomIds(): () => BlockId {
  const used = new Set<string>();
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  return () => {
    for (;;) {
      const bytes = crypto.getRandomValues(new Uint8Array(10));
      let id = "";
      for (const byte of bytes) id += alphabet[byte % alphabet.length];
      if (!used.has(id)) {
        used.add(id);
        return id;
      }
    }
  };
}

// ---- Style names ----

export const headingStyle = /^heading\s*([1-9])$/i;
export const titleStyle = /^title$/i;
export const codeStyle = /^(code|code ?block|source ?code|html ?preformatted|preformatted ?text|macro ?text|verbatim)$/i;
export const quoteStyle = /^(quote|intense ?quote|block ?text|block ?quote|quotations)$/i;
export const linkStyle = /^(hyperlink|followed ?hyperlink|internet ?link|visited ?internet ?link)$/i;
export const codeCharStyle = /code|verbatim/i;
export const monospaceFont =
  /^(courier|courier new|consolas|menlo|monaco|lucida console|source code pro|fira code|fira mono|jetbrains mono|dejavu sans mono|liberation mono|roboto mono|sf mono|cascadia code|cascadia mono|ubuntu mono|monospace)$/i;

// ---- Inline content ----

/** Run formatting a style or a run sets. Undefined means "not set here". */
export interface RunLook {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  superscript?: boolean;
  subscript?: boolean;
  /** null: highlighted with the default color. */
  highlight?: string | null | false;
}

export const markOrder = ["link", "bold", "italic", "underline", "strike", "code", "highlight", "subscript", "superscript"];

export function marksOf(look: RunLook, href: string | undefined): Mark[] {
  const marks: Mark[] = [];
  if (href) marks.push({ type: "link", attrs: { href } });
  if (look.code) {
    marks.push({ type: "code" });
    return marks;
  }
  if (look.bold) marks.push({ type: "bold" });
  if (look.italic) marks.push({ type: "italic" });
  // Links are underlined by their style; an underline inside a link is not a separate mark.
  if (look.underline && !href) marks.push({ type: "underline" });
  if (look.strike) marks.push({ type: "strike" });
  if (look.highlight !== undefined && look.highlight !== false) marks.push({ type: "highlight", attrs: { color: look.highlight } });
  if (look.subscript) marks.push({ type: "subscript" });
  else if (look.superscript) marks.push({ type: "superscript" });
  return marks.sort((a, b) => markOrder.indexOf(a.type) - markOrder.indexOf(b.type));
}

/** Mark by mark; review marks of neighbouring runs are usually the same objects, so most compare by reference. */
export function sameMarks(a: readonly Mark[] | undefined, b: readonly Mark[] | undefined): boolean {
  if (a === b) return true;
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  return left.every((mark, index) => mark === right[index] || JSON.stringify(mark) === JSON.stringify(right[index]));
}

/** Merges neighbouring runs with the same marks and drops empty ones. */
export function normalizeInlines(content: readonly Inline[]): Inline[] {
  const result: Inline[] = [];
  for (const inline of content) {
    if (isTextRun(inline)) {
      if (!inline.text) continue;
      const last = result[result.length - 1];
      if (last && isTextRun(last) && sameMarks(last.marks, inline.marks)) {
        result[result.length - 1] = { ...last, text: last.text + inline.text } satisfies TextRun;
        continue;
      }
    }
    result.push(inline);
  }
  return result;
}

export function dropLeadingSpace(content: Inline[]): Inline[] {
  const first = content[0];
  if (first && isTextRun(first) && first.text.startsWith(" ")) return [{ ...first, text: first.text.slice(1) }, ...content.slice(1)];
  return content;
}

export function leadingCheckbox(content: Inline[]): { checked: boolean; rest: Inline[] } | undefined {
  const first = content[0];
  if (!first || !isTextRun(first)) return undefined;
  const match = /^([☐☑☒])\s?/.exec(first.text);
  if (!match) return undefined;
  const rest = first.text.slice(match[0].length);
  return { checked: match[1] !== "☐", rest: normalizeInlines([{ ...first, text: rest }, ...content.slice(1)]) };
}

/** The link target if documents may link to it (see `isExportableHref`); otherwise the text stays, without a link. */
export function safeHref(href: string | undefined): string | undefined {
  return href !== undefined && isExportableHref(href) ? href : undefined;
}

// ---- Tables ----

/** A cell as read from a row, before empty slots are filled. */
export interface DraftCell {
  readonly column: number;
  readonly colspan: number;
  rowspan: number;
  readonly children: MutableBlock[];
}

/** A table as read from a file, before its blocks are made. No two cells overlap. */
export interface TableCells {
  readonly caption: Inline[];
  readonly columns: readonly { readonly width: number | null; readonly header: boolean; readonly align: "left" | "center" | "right" | null }[];
  /** Rows at the top that are header rows. */
  readonly headerRowCount: number;
  readonly cellsByRow: readonly (readonly DraftCell[])[];
}

/** The table block for the cells, with an empty cell in every slot that none covers. `countCell` is called for each of those. */
export function tableFromCells(table: TableCells, createId: () => BlockId, countCell: () => void): MutableBlock {
  const columnCount = table.columns.length;
  const columnIds = table.columns.map(() => createId());
  const columns: MutableBlock[] = columnIds.map((id, index) => ({ id, type: "table_column", attrs: { ...table.columns[index]! } }));

  // Cells in column order, with an empty cell wherever a short row leaves a slot nobody covers.
  const coveredRows = new Array<number>(columnCount).fill(0);
  // The cell covering each column while it has rows left to cover.
  const coverers = new Array<MutableBlock | undefined>(columnCount);
  const rows: MutableBlock[] = [];
  table.cellsByRow.forEach((cells, rowIndex) => {
    const children: MutableBlock[] = [];
    let next = 0;
    for (let column = 0; column < columnCount; ) {
      if (coveredRows[column]! > 0) {
        column++;
        continue;
      }
      while (cells[next] && cells[next]!.column < column) next++;
      const draft = cells[next];
      if (draft && draft.column === column) {
        next++;
        const colspan = Math.min(draft.colspan, columnCount - column);
        const block: MutableBlock = { id: createId(), type: "table_cell", attrs: { column: columnIds[column]!, colspan, rowspan: draft.rowspan }, children: draft.children };
        children.push(block);
        for (let covered = column; covered < column + colspan; covered++) {
          coveredRows[covered] = draft.rowspan;
          coverers[covered] = block;
        }
        column += colspan;
      } else {
        countCell();
        children.push({
          id: createId(),
          type: "table_cell",
          attrs: { column: columnIds[column]!, colspan: 1, rowspan: 1 },
          children: [{ id: createId(), type: "paragraph", content: [] }],
        });
        coveredRows[column] = 1;
        coverers[column] = children[children.length - 1];
        column++;
      }
    }
    if (children.length === 0) {
      // Every slot of the row is covered from above, and a row needs a cell: the row goes, and the cells that covered it get shorter.
      const shortened = new Set<MutableBlock>();
      for (let column = 0; column < columnCount; column++) {
        const block = coverers[column];
        if (coveredRows[column]! > 0 && block && !shortened.has(block)) {
          shortened.add(block);
          block.attrs!.rowspan = (block.attrs!.rowspan as number) - 1;
        }
      }
    }
    for (let column = 0; column < columnCount; column++) if (coveredRows[column]! > 0) coveredRows[column]!--;
    if (children.length > 0) rows.push({ id: createId(), type: "table_row", attrs: { header: rowIndex < table.headerRowCount }, children });
  });

  const caption: MutableBlock[] = table.caption.length > 0 ? [{ id: createId(), type: "table_caption", content: table.caption }] : [];
  return { id: createId(), type: "table", children: [...caption, ...columns, ...rows] };
}

// ---- Images ----

export interface PendingImage {
  readonly attrs: Record<string, JsonValue>;
  readonly path: string;
  readonly bytes: Uint8Array;
  /** Set when the path doesn't tell the type; the default goes by its extension. */
  readonly mime?: string;
}

export async function uploadImages(pending: readonly PendingImage[], upload: (bytes: Uint8Array, mime: string) => string | Promise<string>): Promise<void> {
  const byPath = new Map<string, Promise<string>>();
  await Promise.all(
    pending.map(async (image) => {
      let src = byPath.get(image.path);
      if (!src) {
        const extension = image.path.slice(image.path.lastIndexOf(".") + 1);
        src = Promise.resolve(upload(image.bytes, image.mime ?? mimeOfExtension(extension)));
        byPath.set(image.path, src);
      }
      image.attrs.src = await src;
    }),
  );
}

