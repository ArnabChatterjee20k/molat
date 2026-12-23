// A chart block on a slide: a group of PowerPoint shapes and text boxes made from the charts package's own drawing, so it
// shows in every program that opens a .pptx and stays sharp at any size.
import { chartDrawing, ChartError, chartSizeIn, type ChartType, type DrawingStep, type DrawnShape, type DrawnText, MAX_INLINE_CSV_LENGTH, readCsv, renderChart, type RenderedChart } from "@molat/charts";
import type { Block } from "@molat/engine";
import { el, escapeText } from "../xml.ts";
import type { Box } from "./layout.ts";

/** English Metric Units in a hundredth of a point, the unit of font sizes. */
const emuPerSizeUnit = 127;

/** The chart drawn to fill `space`, or at its own size without one; null when its data or spec can't be drawn. Errors other than ChartError are not hidden. */
export function renderedChart(block: Block, space?: Box): RenderedChart | null {
  const { spec, csv } = block.attrs ?? {};
  if (typeof csv !== "string" || csv.length > MAX_INLINE_CSV_LENGTH) return null;
  try {
    const table = readCsv(csv, { header: true, limits: { maxLength: MAX_INLINE_CSV_LENGTH } });
    const type = (spec as { type?: ChartType } | null | undefined)?.type;
    return renderChart(table, spec, { background: false, ...(space ? chartSizeIn(type, { width: space.cx, height: space.cy }) : {}) });
  } catch (error) {
    if (error instanceof ChartError) return null;
    throw error;
  }
}

/** The chart as a `p:grpSp`, at the top left of `space`. `nextId` gives each shape on the slide its own id. */
export function chartXml(chart: RenderedChart, space: Box, nextId: () => number): string {
  const scale = Math.min(space.cx / chart.width, space.cy / chart.height);
  const { shapes, texts } = chartDrawing(chart.svg);
  const id = nextId();
  const frame = `<a:off x="${space.x}" y="${space.y}"/><a:ext cx="${Math.round(chart.width * scale)}" cy="${Math.round(chart.height * scale)}"/>`;
  return el(
    "p:grpSp",
    undefined,
    el("p:nvGrpSpPr", undefined, el("p:cNvPr", { id, name: `Chart ${id - 1}`, descr: chart.alt.replace(/[\u2068\u2069]/g, "") }) + el("p:cNvGrpSpPr") + el("p:nvPr")) +
      el("p:grpSpPr", undefined, `<a:xfrm>${frame}${frame.replace("a:off", "a:chOff").replace("a:ext", "a:chExt")}</a:xfrm>`) +
      runsOfOneStyle(shapes).map((run) => shapesXml(run, scale, space, nextId())).join("") +
      texts.map((line) => textXml(line, scale, space, nextId())).join(""),
  );
}

function colorXml(color: string, opacity = 1): string {
  return el("a:solidFill", undefined, el("a:srgbClr", { val: color.slice(1).toUpperCase() }, opacity < 1 ? el("a:alpha", { val: Math.round(opacity * 100_000) }) : ""));
}

/** Shapes that follow each other in one style (the bars of a series, the dots of a scatter), so they become one PowerPoint shape. */
function runsOfOneStyle(shapes: readonly DrawnShape[]): DrawnShape[][] {
  const runs: DrawnShape[][] = [];
  let last = "";
  for (const shape of shapes) {
    const style = `${shape.fill} ${shape.fillOpacity} ${shape.stroke} ${shape.strokeWidth} ${shape.isRound}`;
    if (style === last) runs[runs.length - 1]!.push(shape);
    else runs.push([shape]);
    last = style;
  }
  return runs;
}

/** Shapes of one style as a `p:sp` with a path for each, so overlapping ones don't cut holes in each other. */
function shapesXml(shapes: readonly DrawnShape[], scale: number, space: Box, id: number): string {
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { steps } of shapes) {
    for (const step of steps) {
      for (let i = 1; i < step.length; i += 2) {
        left = Math.min(left, step[i] as number);
        right = Math.max(right, step[i] as number);
        top = Math.min(top, step[i + 1] as number);
        bottom = Math.max(bottom, step[i + 1] as number);
      }
    }
  }
  if (left > right) return "";
  const width = Math.max(1, Math.round((right - left) * scale));
  const height = Math.max(1, Math.round((bottom - top) * scale));
  const point = (x: number, y: number) => `<a:pt x="${Math.round((x - left) * scale)}" y="${Math.round((y - top) * scale)}"/>`;
  const stepXml = (step: DrawingStep): string => {
    if (step[0] === "h") return "<a:close/>";
    if (step[0] === "c") return `<a:cubicBezTo>${point(step[1], step[2])}${point(step[3], step[4])}${point(step[5], step[6])}</a:cubicBezTo>`;
    return step[0] === "m" ? `<a:moveTo>${point(step[1], step[2])}</a:moveTo>` : `<a:lnTo>${point(step[1], step[2])}</a:lnTo>`;
  };
  const { fill, fillOpacity, stroke, strokeWidth, isRound } = shapes[0]!;
  const line =
    stroke === null
      ? el("a:ln", undefined, el("a:noFill"))
      : el("a:ln", { w: Math.max(1, Math.round(strokeWidth * scale)), cap: isRound ? "rnd" : "flat" }, colorXml(stroke) + (isRound ? el("a:round") : el("a:miter", { lim: 800000 })));
  // A scatter can have thousands of dots, and an arc takes a quarter of the text of four curves.
  const circleXml = (start: DrawingStep, radius: number): string => {
    const r = Math.max(1, Math.round(radius * scale));
    return `${stepXml(start)}<a:arcTo wR="${r}" hR="${r}" stAng="0" swAng="10800000"/><a:arcTo wR="${r}" hR="${r}" stAng="10800000" swAng="10800000"/><a:close/>`;
  };
  const paths = shapes.map(({ steps, radius }) => `<a:path w="${width}" h="${height}">${radius === undefined ? steps.map(stepXml).join("") : circleXml(steps[0]!, radius)}</a:path>`).join("");
  return el(
    "p:sp",
    undefined,
    el("p:nvSpPr", undefined, el("p:cNvPr", { id, name: `Shape ${id - 1}` }) + el("p:cNvSpPr") + el("p:nvPr")) +
      el(
        "p:spPr",
        undefined,
        `<a:xfrm><a:off x="${space.x + Math.round(left * scale)}" y="${space.y + Math.round(top * scale)}"/><a:ext cx="${width}" cy="${height}"/></a:xfrm>` +
          `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst>${paths}</a:pathLst></a:custGeom>` +
          (fill === null ? el("a:noFill") : colorXml(fill, fillOpacity)) +
          line,
      ),
  );
}

function textXml(line: DrawnText, scale: number, space: Box, id: number): string {
  const size = line.size * scale;
  // Fonts differ between programs, so the box has room to spare; the text keeps to its anchor inside it.
  const width = Math.round(line.width * scale * 1.3 + size);
  const height = Math.round(size * 1.2);
  // The first line's baseline sits about this far below the top of its box.
  const ascent = size * 0.93;
  const x = space.x + line.x * scale;
  const y = space.y + line.y * scale;
  // How far the box's middle is from the anchor, along the text.
  const shift = line.anchor === "middle" ? 0 : line.anchor === "end" ? -width / 2 : width / 2;
  // A turned box is placed by its middle: PowerPoint turns it about that point.
  const middle = line.isVertical ? { x: x - ascent + height / 2, y: y - shift } : { x: x + shift, y: y - ascent + height / 2 };
  const align = { start: "l", middle: "ctr", end: "r" }[line.anchor];
  return el(
    "p:sp",
    undefined,
    el("p:nvSpPr", undefined, el("p:cNvPr", { id, name: `Label ${id - 1}` }) + el("p:cNvSpPr", { txBox: 1 }) + el("p:nvPr")) +
      el(
        "p:spPr",
        undefined,
        el("a:xfrm", { rot: line.isVertical ? 16_200_000 : undefined }, el("a:off", { x: Math.round(middle.x - width / 2), y: Math.round(middle.y - height / 2) }) + el("a:ext", { cx: width, cy: height })) +
          el("a:prstGeom", { prst: "rect" }, el("a:avLst")) +
          el("a:noFill"),
      ) +
      el(
        "p:txBody",
        undefined,
        el("a:bodyPr", { wrap: "none", lIns: 0, tIns: 0, rIns: 0, bIns: 0, anchor: "t" }, el("a:noAutofit")) +
          el("a:lstStyle") +
          el(
            "a:p",
            undefined,
            el("a:pPr", { algn: align }) +
              el("a:r", undefined, el("a:rPr", { lang: "en-US", sz: Math.max(100, Math.round(size / emuPerSizeUnit)), b: line.isBold ? 1 : undefined, dirty: 0 }, colorXml(line.color)) + `<a:t>${escapeText(line.text)}</a:t>`),
          ),
      ),
  );
}
