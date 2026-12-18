// A chart block in a .docx: the charts package's own SVG as the picture (Word 2016 and later read `svgBlip`), a one-pixel
// PNG as the picture's required raster stand-in, and the chart's data as a table after it, which every reader can show.
// The SVG is always the charts package's output for the block's data and spec, never SVG from a document.
import { ChartError, MAX_INLINE_CSV_LENGTH, readCsv, renderChart } from "@molat/charts";
import type { Block } from "@molat/engine";

/** Charts written as pictures in one export; later charts are written as their title. Each costs a render. */
export const maxCharts = 100;
/** Rows of a chart's data table; the rest are summarised in one line after it. */
export const maxChartTableRows = 200;

/** `uri` of the extension that holds a picture's SVG, and the namespace of its `svgBlip` element. */
export const svgBlipUri = "{96DAC541-7B7A-43D3-8B79-37D633B846F1}";
export const svgBlipNamespace = "http://schemas.microsoft.com/office/drawing/2016/SVG/main";

/** A white 1×1 PNG: the stand-in a picture's `a:blip` names for readers that can't draw its SVG. */
export const whitePixelPng: Uint8Array = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4//8/AAX+Av4zEpUUAAAAAElFTkSuQmCC"),
  (char) => char.charCodeAt(0),
);

/** A chart ready to write: its SVG, its size in CSS pixels, its alternative text and its data as a table block. */
export interface DocxChart {
  readonly svg: string;
  readonly width: number;
  readonly height: number;
  readonly alt: string;
  /** The data as a table with the title as caption; null when the data has no rows. */
  readonly table: Block | null;
  /** Rows of the data left out of the table. */
  readonly omittedRows: number;
}

/** What a chart that isn't drawn says: its title when it has one. */
export function chartTitle(block: Block): string {
  const title = (block.attrs?.spec as { title?: unknown } | undefined)?.title;
  return typeof title === "string" && title.trim() !== "" ? title : "Chart";
}

/** The chart a block holds, or null when its data or spec can't be drawn. Errors other than ChartError are not hidden. */
export function chartForDocx(block: Block): DocxChart | null {
  const { spec, csv } = block.attrs ?? {};
  if (typeof csv !== "string" || csv.length > MAX_INLINE_CSV_LENGTH) return null;
  try {
    const data = readCsv(csv, { header: true, limits: { maxLength: MAX_INLINE_CSV_LENGTH } });
    const rendered = renderChart(data, spec);
    const names = data.columns.map((column) => column.name);
    const shown = Math.min(data.rowCount, maxChartTableRows);
    const columns: Block[] = names.map((_, index) => ({ id: `${block.id}/column${index}`, type: "table_column", attrs: { width: null, header: false, align: null } }));
    const row = (id: string, cells: readonly string[], isHeader: boolean): Block => ({
      id,
      type: "table_row",
      attrs: { header: isHeader },
      children: cells.map((cell, index) => ({
        id: `${id}/cell${index}`,
        type: "table_cell",
        attrs: { column: columns[index]!.id, colspan: 1, rowspan: 1 },
        children: [{ id: `${id}/cell${index}/text`, type: "paragraph", content: cell === "" ? [] : [{ text: cell }] }],
      })),
    });
    const rows: Block[] = [row(`${block.id}/header`, names, true)];
    for (let r = 0; r < shown; r++) rows.push(row(`${block.id}/row${r}`, data.columns.map((column) => column.cells[r] ?? ""), false));
    const caption: Block = { id: `${block.id}/caption`, type: "table_caption", content: [{ text: chartTitle(block) }] };
    return {
      svg: rendered.svg,
      width: rendered.width,
      height: rendered.height,
      alt: rendered.alt.replace(/[⁨⁩]/g, ""),
      table: { id: `${block.id}/data`, type: "table", children: [caption, ...columns, ...rows] },
      omittedRows: data.rowCount - shown,
    };
  } catch (error) {
    if (error instanceof ChartError) return null;
    throw error;
  }
}
