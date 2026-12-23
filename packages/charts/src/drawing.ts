// A chart as shapes and text, for writers that draw it themselves (PDF pages, PowerPoint slides). Read back from the SVG
// renderChart wrote: only the elements and attributes this package writes, never SVG from a document.
import { textWidth } from "./svg.ts";

/** One step of an outline, in the chart's own units: move, line, cubic curve (two control points, then the end) or close. */
export type DrawingStep = readonly ["m" | "l", number, number] | readonly ["c", number, number, number, number, number, number] | readonly ["h"];

/** A filled or stroked outline. Colours are `#rrggbb`, or null for none. */
export interface DrawnShape {
  readonly steps: readonly DrawingStep[];
  readonly fill: string | null;
  /** 0 to 1. */
  readonly fillOpacity: number;
  readonly stroke: string | null;
  readonly strokeWidth: number;
  /** Line ends and corners are round. */
  readonly isRound: boolean;
  readonly isEvenOdd: boolean;
  /** Set for a circle, whose steps start at its right: a writer with arcs can write one instead. */
  readonly radius?: number;
}

/** One line of text. */
export interface DrawnText {
  readonly text: string;
  /** Where the text starts, centres or ends (`anchor`), and its baseline. */
  readonly x: number;
  readonly y: number;
  readonly anchor: "start" | "middle" | "end";
  readonly size: number;
  readonly isBold: boolean;
  readonly color: string;
  /** Turned a quarter turn about (x, y), so it reads from bottom to top. */
  readonly isVertical: boolean;
  /** About how wide the text is. */
  readonly width: number;
}

export interface ChartDrawing {
  /** In drawing order. Text goes on top of all of them. */
  readonly shapes: readonly DrawnShape[];
  readonly texts: readonly DrawnText[];
}

/** The shapes and text of a chart, from the `svg` renderChart gave. */
export function chartDrawing(svg: string): ChartDrawing {
  const shapes: DrawnShape[] = [];
  const texts: DrawnText[] = [];
  let textAttrs: Map<string, string> | null = null;
  let textContent = "";
  let hiddenDepth = 0;
  const tokens = /<(\/?)([A-Za-z][A-Za-z0-9]*)((?:\s+[A-Za-z][A-Za-z0-9:-]*="[^"]*")*)\s*(\/?)>|([^<]+)/g;
  for (let token = tokens.exec(svg); token !== null; token = tokens.exec(svg)) {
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
        const line = textAttrs && drawnText(textContent, textAttrs);
        if (line) texts.push(line);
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
    const number = (key: string) => {
      const value = Number(attrs.get(key));
      return attrs.has(key) && Number.isFinite(value) ? value : 0;
    };
    switch (name) {
      case "rect":
        shapes.push(drawnShape(roundedRectangle(number("x"), number("y"), number("width"), number("height"), number("rx")), attrs));
        break;
      case "circle":
        shapes.push({ ...drawnShape(ellipse(number("cx"), number("cy"), number("r"), number("r")), attrs), radius: number("r") });
        break;
      case "line":
        shapes.push(drawnShape([["m", number("x1"), number("y1")], ["l", number("x2"), number("y2")]], new Map(attrs).set("fill", "none")));
        break;
      case "path": {
        const steps = pathSteps(attrs.get("d") ?? "");
        if (steps) shapes.push(drawnShape(steps, attrs));
        break;
      }
      default:
        break;
    }
  }
  return { shapes, texts };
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

/** A colour written as `#rgb` or `#rrggbb`, as `#rrggbb`; `none` and anything else is null. */
function colorOf(value: string | undefined): string | null {
  const hex = /^#([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(value ?? "")?.[1];
  if (!hex) return null;
  return `#${hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex}`.toLowerCase();
}

/** A shape with the fill, stroke and line style its attributes name. */
function drawnShape(steps: readonly DrawingStep[], attrs: Map<string, string>): DrawnShape {
  const opacity = attrs.has("fill-opacity") ? Number(attrs.get("fill-opacity")) : 1;
  const strokeWidth = Number(attrs.get("stroke-width") ?? 1);
  return {
    steps,
    // SVG paints black where no fill is given.
    fill: colorOf(attrs.has("fill") ? attrs.get("fill") : "#000000"),
    fillOpacity: Number.isFinite(opacity) ? Math.min(1, Math.max(0, opacity)) : 1,
    stroke: colorOf(attrs.get("stroke")),
    strokeWidth: Number.isFinite(strokeWidth) ? strokeWidth : 1,
    isRound: attrs.get("stroke-linejoin") === "round" || attrs.get("stroke-linecap") === "round",
    isEvenOdd: attrs.get("fill-rule") === "evenodd",
  };
}

/** One text element, or null when it shows nothing. */
function drawnText(text: string, attrs: Map<string, string>): DrawnText | null {
  const size = Number(attrs.get("font-size") ?? 16);
  if (!(size > 0) || text.trim() === "") return null;
  const weight = attrs.get("font-weight");
  const anchor = attrs.get("text-anchor");
  return {
    text,
    x: Number(attrs.get("x") ?? 0),
    y: Number(attrs.get("y") ?? 0),
    anchor: anchor === "middle" || anchor === "end" ? anchor : "start",
    size,
    isBold: weight === "bold" || Number(weight) >= 600,
    color: colorOf(attrs.get("fill")) ?? "#000000",
    // Only the quarter turn the axis title uses: rotate(-90 …) about the text's own origin.
    isVertical: /^rotate\(-90\b/.test(attrs.get("transform") ?? ""),
    width: textWidth(text, size),
  };
}

const circleControl = 0.5523;

function ellipse(cx: number, cy: number, rx: number, ry: number): DrawingStep[] {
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

function roundedRectangle(x: number, y: number, width: number, height: number, radius: number): DrawingStep[] {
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
 * The outline of a path written with the commands the charts package uses (M L H V Q A Z, absolute);
 * null when the path holds anything else.
 */
function pathSteps(d: string): DrawingStep[] | null {
  const tokens = d.match(/[A-Za-z]|-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/g) ?? [];
  const steps: DrawingStep[] = [];
  let current = { x: 0, y: 0 };
  let start = { x: 0, y: 0 };
  let i = 0;
  const at = (point: { x: number; y: number }): [number, number] => [point.x, point.y];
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
        steps.push(...arcSteps(current, end, values));
        current = end;
      }
      isFirst = false;
    } while (i < tokens.length && /^[-.\d]/.test(tokens[i]!));
  }
  return steps;
}

/** An elliptical arc from `from` to `to` as cubic curves, one per quarter turn at most (the SVG arc-to-centre conversion). */
function arcSteps(from: { x: number; y: number }, to: { x: number; y: number }, values: readonly number[]): DrawingStep[] {
  const [rxGiven, ryGiven, rotation, large, sweep] = values as [number, number, number, number, number];
  let rx = Math.abs(rxGiven);
  let ry = Math.abs(ryGiven);
  const end: [number, number] = [to.x, to.y];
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
  const steps: DrawingStep[] = [];
  for (let k = 0; k < parts; k++) {
    const a0 = theta + k * delta;
    const a1 = a0 + delta;
    const [p0x, p0y] = point(a0);
    const [d0x, d0y] = slope(a0);
    const [p1x, p1y] = point(a1);
    const [d1x, d1y] = slope(a1);
    const out = (px: number, py: number): [number, number] => [px, py];
    steps.push(["c", ...out(p0x + handle * d0x, p0y + handle * d0y), ...out(p1x - handle * d1x, p1y - handle * d1y), ...(k === parts - 1 ? end : out(p1x, p1y))]);
  }
  return steps;
}
