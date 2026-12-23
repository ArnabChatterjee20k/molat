// A chart block as vector paint: the shapes and text of the charts package's own drawing, scaled onto the page.
import { chartDrawing, ChartError, chartSizeIn, type DrawnShape, type DrawnText, type ChartType, MAX_INLINE_CSV_LENGTH, readCsv, renderChart } from "@molat/charts";
import type { Block } from "@molat/engine";
import type { FontSet } from "../fonts/faces.ts";
import { layoutLines } from "./lines.ts";
import type { Paint, Rgb, ShapeStep } from "./paint.ts";

/** Charts drawn in one export; later charts are written as their title. Each costs a render, so a document can't ask for countless. */
export const maxCharts = 100;

/** Characters of SVG one export reads in all; the charts past it are written as their title. */
export const maxChartSvgLength = 8_000_000;

/** The chart's SVG and what the export needs to place it. */
export interface ChartPicture {
  readonly svg: string;
  /** Size of the SVG's viewBox, in CSS pixels. */
  readonly width: number;
  readonly height: number;
  /** The text alternative, without the invisible direction marks the charts package wraps names in. */
  readonly alt: string;
}

/** The chart a block holds drawn by the charts package, to fill `space` when given, or null when its data or spec can't be drawn. Other errors are not hidden. */
export function chartPicture(block: Block, space?: { readonly width: number; readonly height: number }): ChartPicture | null {
  const { spec, csv } = block.attrs ?? {};
  if (typeof csv !== "string" || csv.length > MAX_INLINE_CSV_LENGTH) return null;
  try {
    const rendered = renderChart(readCsv(csv, { header: true, limits: { maxLength: MAX_INLINE_CSV_LENGTH } }), spec, space ? chartSizeIn((spec as { type?: ChartType } | null | undefined)?.type, space) : {});
    return { svg: rendered.svg, width: rendered.width, height: rendered.height, alt: rendered.alt.replace(/[⁨⁩]/g, "") };
  } catch (error) {
    if (error instanceof ChartError) return null;
    throw error;
  }
}

/** What a chart that isn't drawn says: its title when it has one. */
export function chartFallbackText(block: Block): string {
  const title = (block.attrs?.spec as { title?: unknown } | undefined)?.title;
  return typeof title === "string" && title.trim() !== "" ? title : "Chart";
}

/**
 * The chart as paint: the picture scaled by `scale` points per pixel, its left edge at `x`, its top at the fragment's
 * top. Shapes come first, then the text, so labels sit on top of marks.
 */
export function chartPaints(picture: ChartPicture, scale: number, x: number, fonts: FontSet): Paint[] {
  const { shapes, texts } = chartDrawing(picture.svg);
  return [...shapes.map((shape) => shapePaint(shape, scale, x)), ...texts.flatMap((line) => textPaints(line, scale, x, fonts))];
}

function rgbOf(color: string): Rgb {
  return [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16) / 255) as unknown as Rgb;
}

/** The shape on the page. A fill's opacity is mixed with the white page. */
function shapePaint(shape: DrawnShape, scale: number, x: number): Paint {
  const { fillOpacity } = shape;
  const fill = shape.fill === null ? null : (rgbOf(shape.fill).map((value) => value * fillOpacity + (1 - fillOpacity)) as unknown as Rgb);
  return {
    kind: "shape",
    steps: shape.steps.map((step): ShapeStep => {
      if (step[0] === "h") return step;
      if (step[0] === "c") return ["c", step[1] * scale + x, step[2] * scale, step[3] * scale + x, step[4] * scale, step[5] * scale + x, step[6] * scale];
      return [step[0], step[1] * scale + x, step[2] * scale];
    }),
    fill,
    stroke: shape.stroke === null ? null : rgbOf(shape.stroke),
    lineWidth: shape.strokeWidth * scale,
    isRound: shape.isRound,
    isEvenOdd: shape.isEvenOdd,
    // Part of the figure, so a chart drawn without any text (a sparkline) still has content to tag.
    isArtifact: false,
  };
}

/** One line of the chart's text, set in the standard sans, placed by its anchor. */
function textPaints(line: DrawnText, scale: number, x: number, fonts: FontSet): Paint[] {
  const color = rgbOf(line.color);
  const size = line.size * scale;
  const px = line.x * scale;
  const py = line.y * scale;
  // The arrow before a KPI's change: the standard fonts have no such character, so it is drawn.
  const arrow = /^[▲▼] /.exec(line.text)?.[0];
  if (arrow) {
    const side = size * 0.75;
    const [tip, base] = arrow[0] === "▲" ? [py - side, py] : [py, py - side];
    const steps: ShapeStep[] = [["m", px + x, base], ["l", px + x + side, base], ["l", px + x + side / 2, tip], ["h"]];
    return [{ kind: "shape", steps, fill: color, stroke: null, lineWidth: 1, isRound: false, isEvenOdd: false, isArtifact: false }, ...textPaints({ ...line, text: line.text.slice(arrow.length) }, scale, x + size, fonts)];
  }
  const [set] = layoutLines([{ text: line.text }], { size, lineHeight: 1, bold: line.isBold, italic: false, mono: false, color, wrap: "words" }, 0, Infinity, fonts);
  if (!set) return [];
  const shift = line.anchor === "middle" ? -set.width / 2 : line.anchor === "end" ? -set.width : 0;
  return set.paints.flatMap((paint): Paint[] => {
    if (paint.kind !== "text") return [];
    return [line.isVertical ? { ...paint, x: px + x, baseline: py - (shift + paint.x), isRotated: true } : { ...paint, x: x + px + shift + paint.x, baseline: py }];
  });
}
