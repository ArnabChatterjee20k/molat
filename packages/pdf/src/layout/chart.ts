// A chart block as vector paint. The charts package draws the chart as a self-contained SVG; this reads that
// SVG back (only the elements and attributes the charts package writes) and turns each shape and text into paint.
// The SVG is always the charts package's own output for the block's data and spec, never SVG from a document.
import { ChartError, chartSizeIn, type ChartType, MAX_INLINE_CSV_LENGTH, readCsv, renderChart } from "@molat/charts";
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
  const shapes: Paint[] = [];
  const texts: Paint[] = [];
  const at = (value: number) => value * scale;
  let textAttrs: Map<string, string> | null = null;
  let textContent = "";
  let hiddenDepth = 0;
  const tokens = /<(\/?)([A-Za-z][A-Za-z0-9]*)((?:\s+[A-Za-z][A-Za-z0-9:-]*="[^"]*")*)\s*(\/?)>|([^<]+)/g;
  for (let token = tokens.exec(picture.svg); token !== null; token = tokens.exec(picture.svg)) {
    const [, closing, name, rawAttrs, selfClosing, content] = token;
    if (content !== undefined) {
      if (textAttrs) textContent += unescapeText(content);
      continue;
    }
    // <title> and <desc> (the alternative texts) are not drawn.
    if (name === "title" || name === "desc") {
      hiddenDepth += closing ? -1 : selfClosing ? 0 : 1;
      continue;
    }
    if (hiddenDepth > 0) continue;
    if (name === "text") {
      if (closing) {
        if (textAttrs) texts.push(...textPaints(textContent, textAttrs, scale, x, fonts));
        textAttrs = null;
        textContent = "";
      } else if (!selfClosing) {
        textAttrs = attributesOf(rawAttrs!);
        textContent = "";
      }
      continue;
    }
    if (closing) continue;
    const attrs = attributesOf(rawAttrs!);
    const number = (key: string, fallback = 0) => {
      const value = Number(attrs.get(key));
      return attrs.has(key) && Number.isFinite(value) ? value : fallback;
    };
    switch (name) {
      case "rect": {
        const steps = roundedRectangle(at(number("x")) + x, at(number("y")), at(number("width")), at(number("height")), at(number("rx")));
        shapes.push(shape(steps, attrs, scale));
        break;
      }
      case "circle": {
        const r = at(number("r"));
        shapes.push(shape(ellipse(at(number("cx")) + x, at(number("cy")), r, r), attrs, scale));
        break;
      }
      case "line": {
        const steps: ShapeStep[] = [["m", at(number("x1")) + x, at(number("y1"))], ["l", at(number("x2")) + x, at(number("y2"))]];
        shapes.push(shape(steps, new Map(attrs).set("fill", "none"), scale));
        break;
      }
      case "path": {
        const steps = pathSteps(attrs.get("d") ?? "", scale, x);
        if (steps) shapes.push(shape(steps, attrs, scale));
        break;
      }
      default:
        break;
    }
  }
  return [...shapes, ...texts];
}

/** The attributes of one tag, by name. */
function attributesOf(raw: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const match of raw.matchAll(/([A-Za-z][A-Za-z0-9:-]*)="([^"]*)"/g)) attrs.set(match[1]!, unescapeText(match[2]!));
  return attrs;
}

const entities: Readonly<Record<string, string>> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

/** Text with the five entities the charts package writes put back. */
function unescapeText(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => entities[entity]!);
}

/** A colour written as `#rgb` or `#rrggbb`; `none` and anything else is null. */
function colorOf(value: string | undefined): Rgb | null {
  const hex = /^#([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(value ?? "")?.[1];
  if (!hex) return null;
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  return [parseInt(full.slice(0, 2), 16) / 255, parseInt(full.slice(2, 4), 16) / 255, parseInt(full.slice(4, 6), 16) / 255];
}

/** A shape with the fill, stroke and line style its attributes name. A fill's opacity is mixed with the white page. */
function shape(steps: readonly ShapeStep[], attrs: Map<string, string>, scale: number): Paint {
  // SVG paints black where no fill is given.
  const base = colorOf(attrs.has("fill") ? attrs.get("fill") : "#000000");
  const opacity = Math.min(1, Math.max(0, attrs.has("fill-opacity") ? Number(attrs.get("fill-opacity")) : 1));
  const fill = base && ([0, 1, 2].map((i) => base[i]! * opacity + (1 - opacity)) as unknown as Rgb);
  const stroke = colorOf(attrs.get("stroke"));
  const lineWidth = Number(attrs.get("stroke-width") ?? 1);
  return {
    kind: "shape",
    steps,
    fill,
    stroke,
    lineWidth: (Number.isFinite(lineWidth) ? lineWidth : 1) * scale,
    isRound: attrs.get("stroke-linejoin") === "round" || attrs.get("stroke-linecap") === "round",
    isEvenOdd: attrs.get("fill-rule") === "evenodd",
    // Part of the figure, so a chart drawn without any text (a sparkline) still has content to tag.
    isArtifact: false,
  };
}

const circleControl = 0.5523;

function ellipse(cx: number, cy: number, rx: number, ry: number): ShapeStep[] {
  const kx = rx * circleControl;
  const ky = ry * circleControl;
  return [
    ["m", cx + rx, cy],
    ["c", cx + rx, cy + ky, cx + kx, cy + ry, cx, cy + ry],
    ["c", cx - kx, cy + ry, cx - rx, cy + ky, cx - rx, cy],
    ["c", cx - rx, cy - ky, cx - kx, cy - ry, cx, cy - ry],
    ["c", cx + kx, cy - ry, cx + rx, cy - ky, cx + rx, cy],
    ["h"],
  ];
}

function roundedRectangle(x: number, y: number, width: number, height: number, radius: number): ShapeStep[] {
  const r = Math.min(Math.max(0, radius), width / 2, height / 2);
  if (r === 0) return [["m", x, y], ["l", x + width, y], ["l", x + width, y + height], ["l", x, y + height], ["h"]];
  const k = r * (1 - circleControl);
  return [
    ["m", x + r, y],
    ["l", x + width - r, y],
    ["c", x + width - k, y, x + width, y + k, x + width, y + r],
    ["l", x + width, y + height - r],
    ["c", x + width, y + height - k, x + width - k, y + height, x + width - r, y + height],
    ["l", x + r, y + height],
    ["c", x + k, y + height, x, y + height - k, x, y + height - r],
    ["l", x, y + r],
    ["c", x, y + k, x + k, y, x + r, y],
    ["h"],
  ];
}

/** How many numbers each path command takes. */
const arity: Readonly<Record<string, number>> = { M: 2, L: 2, H: 1, V: 1, Q: 4, A: 7, Z: 0 };

/**
 * The outline of a path written with the commands the charts package uses (M L H V Q A Z, absolute), scaled and moved
 * right by `x`; null when the path holds anything else.
 */
function pathSteps(d: string, scale: number, x: number): ShapeStep[] | null {
  const tokens = d.match(/[A-Za-z]|-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/g) ?? [];
  const steps: ShapeStep[] = [];
  let current = { x: 0, y: 0 };
  let start = { x: 0, y: 0 };
  let i = 0;
  const at = (point: { x: number; y: number }): [number, number] => [point.x * scale + x, point.y * scale];
  while (i < tokens.length) {
    const command = tokens[i++]!;
    const count = Object.hasOwn(arity, command) ? arity[command]! : -1;
    if (count < 0) return null;
    if (count === 0) {
      steps.push(["h"]);
      current = start;
      continue;
    }
    let isFirst = true;
    // A command repeats while numbers follow it; extra pairs after a move are lines.
    do {
      const values = tokens.slice(i, i + count).map(Number);
      if (values.length < count || values.some((value) => !Number.isFinite(value))) return null;
      i += count;
      if (command === "M") {
        current = { x: values[0]!, y: values[1]! };
        if (isFirst) start = current;
        steps.push([isFirst ? "m" : "l", ...at(current)]);
      } else if (command === "L" || command === "H" || command === "V") {
        current = { x: command === "V" ? current.x : values[0]!, y: command === "H" ? current.y : command === "V" ? values[0]! : values[1]! };
        steps.push(["l", ...at(current)]);
      } else if (command === "Q") {
        const control = { x: values[0]!, y: values[1]! };
        const end = { x: values[2]!, y: values[3]! };
        const c1 = { x: current.x + (2 / 3) * (control.x - current.x), y: current.y + (2 / 3) * (control.y - current.y) };
        const c2 = { x: end.x + (2 / 3) * (control.x - end.x), y: end.y + (2 / 3) * (control.y - end.y) };
        steps.push(["c", ...at(c1), ...at(c2), ...at(end)]);
        current = end;
      } else {
        const end = { x: values[5]!, y: values[6]! };
        steps.push(...arcSteps(current, end, values, scale, x));
        current = end;
      }
      isFirst = false;
    } while (i < tokens.length && /^[-.\d]/.test(tokens[i]!));
  }
  return steps;
}

/** An elliptical arc from `from` to `to` as cubic curves, one per quarter turn at most (the SVG arc-to-centre conversion). */
function arcSteps(from: { x: number; y: number }, to: { x: number; y: number }, values: readonly number[], scale: number, offsetX: number): ShapeStep[] {
  const [rxGiven, ryGiven, rotation, large, sweep] = values as [number, number, number, number, number];
  let rx = Math.abs(rxGiven);
  let ry = Math.abs(ryGiven);
  const end: [number, number] = [to.x * scale + offsetX, to.y * scale];
  if (rx === 0 || ry === 0 || (from.x === to.x && from.y === to.y)) return [["l", ...end]];
  const phi = (rotation * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (from.x - to.x) / 2;
  const dy = (from.y - to.y) / 2;
  const x1 = cos * dx + sin * dy;
  const y1 = -sin * dx + cos * dy;
  const radii = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  if (radii > 1) {
    rx *= Math.sqrt(radii);
    ry *= Math.sqrt(radii);
  }
  const numerator = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
  const denominator = rx * rx * y1 * y1 + ry * ry * x1 * x1;
  const coefficient = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, numerator / denominator));
  const cx1 = (coefficient * rx * y1) / ry;
  const cy1 = (-coefficient * ry * x1) / rx;
  const cx = cos * cx1 - sin * cy1 + (from.x + to.x) / 2;
  const cy = sin * cx1 + cos * cy1 + (from.y + to.y) / 2;
  const angle = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const theta = angle(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry);
  let sweepAngle = angle((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry);
  if (!sweep && sweepAngle > 0) sweepAngle -= 2 * Math.PI;
  else if (sweep && sweepAngle < 0) sweepAngle += 2 * Math.PI;
  const parts = Math.max(1, Math.ceil(Math.abs(sweepAngle) / (Math.PI / 2) - 1e-9));
  const delta = sweepAngle / parts;
  const handle = (4 / 3) * Math.tan(delta / 4);
  const point = (a: number): [number, number] => [cx + rx * Math.cos(a) * cos - ry * Math.sin(a) * sin, cy + rx * Math.cos(a) * sin + ry * Math.sin(a) * cos];
  const slope = (a: number): [number, number] => [-rx * Math.sin(a) * cos - ry * Math.cos(a) * sin, -rx * Math.sin(a) * sin + ry * Math.cos(a) * cos];
  const steps: ShapeStep[] = [];
  for (let k = 0; k < parts; k++) {
    const a0 = theta + k * delta;
    const a1 = a0 + delta;
    const [p0x, p0y] = point(a0);
    const [d0x, d0y] = slope(a0);
    const [p1x, p1y] = point(a1);
    const [d1x, d1y] = slope(a1);
    const out = (px: number, py: number): [number, number] => [px * scale + offsetX, py * scale];
    steps.push(["c", ...out(p0x + handle * d0x, p0y + handle * d0y), ...out(p1x - handle * d1x, p1y - handle * d1y), ...(k === parts - 1 ? end : out(p1x, p1y))]);
  }
  return steps;
}

/** One SVG text element as text paint: set in the standard sans (bold from weight 600), placed by its anchor, turned a quarter turn when it says so. */
function textPaints(text: string, attrs: Map<string, string>, scale: number, x: number, fonts: FontSet): Paint[] {
  // The arrow before a KPI's change: the standard fonts have no such character, so it is drawn.
  const arrow = /^[▲▼] /.exec(text)?.[0];
  if (arrow) {
    const size = Number(attrs.get("font-size") ?? 16) * scale;
    const left = Number(attrs.get("x") ?? 0) * scale + x;
    const baseline = Number(attrs.get("y") ?? 0) * scale;
    const side = size * 0.75;
    const [tip, base] = arrow[0] === "▲" ? [baseline - side, baseline] : [baseline, baseline - side];
    const steps: ShapeStep[] = [["m", left, base], ["l", left + side, base], ["l", left + side / 2, tip], ["h"]];
    return [shape(steps, attrs, scale), ...textPaints(text.slice(arrow.length), attrs, scale, x + size, fonts)];
  }
  const color = colorOf(attrs.get("fill")) ?? [0, 0, 0];
  const size = Number(attrs.get("font-size") ?? 16) * scale;
  const weight = attrs.get("font-weight");
  const isBold = weight === "bold" || Number(weight) >= 600;
  if (!(size > 0) || text.trim() === "") return [];
  const [line] = layoutLines([{ text }], { size, lineHeight: 1, bold: isBold, italic: false, mono: false, color, wrap: "words" }, 0, Infinity, fonts);
  if (!line) return [];
  const anchor = attrs.get("text-anchor");
  const shift = anchor === "middle" ? -line.width / 2 : anchor === "end" ? -line.width : 0;
  const px = Number(attrs.get("x") ?? 0) * scale;
  const py = Number(attrs.get("y") ?? 0) * scale;
  // Only the quarter turn the axis title uses: rotate(-90 …) about the text's own origin, so it reads bottom to top.
  const isRotated = /^rotate\(-90\b/.test(attrs.get("transform") ?? "");
  return line.paints.flatMap((paint): Paint[] => {
    if (paint.kind !== "text") return [];
    return [isRotated ? { ...paint, x: px + x, baseline: py - (shift + paint.x), isRotated: true } : { ...paint, x: x + px + shift + paint.x, baseline: py }];
  });
}
