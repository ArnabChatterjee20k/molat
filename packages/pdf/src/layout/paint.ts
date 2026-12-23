// What layout hands to the writer: things to paint, in points, positioned on the page.
import type { CalloutTone } from "@molat/engine";
import type { FaceChoice } from "../fonts/faces.ts";

/** A color as red, green, blue, each 0–1. */
export type Rgb = readonly [number, number, number];

/** Where a link goes: a web address, or a block of this document. */
export type LinkTarget = { readonly uri: string } | { readonly blockId: string };

/** One step of a drawn outline, in points from the fragment's top left: move, line, cubic curve (two control points, then the end) or close. */
export type ShapeStep = readonly ["m" | "l", number, number] | readonly ["c", number, number, number, number, number, number] | readonly ["h"];

/**
 * One thing to paint. `y` and `baseline` count down from the top of the fragment it belongs to; `x` is from the page's
 * left edge. `isArtifact` marks decoration (backgrounds, rules, underlines) that the document's structure leaves out.
 */
export type Paint =
  | { readonly kind: "text"; readonly x: number; readonly baseline: number; readonly size: number; readonly choice: FaceChoice; readonly text: string; readonly color: Rgb; readonly isArtifact: boolean; readonly isRotated?: boolean }
  | { readonly kind: "rect"; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly color: Rgb; readonly isArtifact: boolean }
  | { readonly kind: "ellipse"; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly color: Rgb; readonly isFilled: boolean; readonly isArtifact: boolean }
  | { readonly kind: "line"; readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number; readonly width: number; readonly color: Rgb; readonly isArtifact: boolean }
  | { readonly kind: "path"; readonly points: readonly (readonly [number, number])[]; readonly width: number; readonly color: Rgb; readonly isArtifact: boolean }
  | { readonly kind: "box"; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly lineWidth: number; readonly color: Rgb; readonly isArtifact: boolean }
  | { readonly kind: "shape"; readonly steps: readonly ShapeStep[]; readonly fill: Rgb | null; readonly stroke: Rgb | null; readonly lineWidth: number; readonly isRound: boolean; readonly isEvenOdd: boolean; readonly isArtifact: boolean }
  | { readonly kind: "image"; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly image: number; readonly isArtifact: boolean };

const hex = (value: string): Rgb => [
  parseInt(value.slice(0, 2), 16) / 255,
  parseInt(value.slice(2, 4), 16) / 255,
  parseInt(value.slice(4, 6), 16) / 255,
];

export const colors = {
  text: hex("1f2328"),
  muted: hex("57606a"),
  link: hex("0b57d0"),
  rule: hex("d0d7de"),
  quoteBar: hex("d0d7de"),
  codeBackground: hex("f3f4f6"),
  inlineCodeBackground: hex("eceef1"),
  checkbox: hex("57606a"),
  tableBorder: hex("afb8c1"),
  callout: { note: hex("0b62c4"), tip: hex("176f31"), important: hex("7a3fc9"), warning: hex("8a5700"), caution: hex("b42318") } satisfies Record<CalloutTone, Rgb>,
} as const;

/** Named highlight colors (Word's set and the usual CSS names), lighter so text stays readable on them. */
const namedHighlights: Readonly<Record<string, string>> = {
  yellow: "fff3a3",
  green: "c8f0c0",
  cyan: "c4f1f5",
  magenta: "f7c6f2",
  blue: "c9dcff",
  red: "ffc9c9",
  darkblue: "9db4e8",
  darkcyan: "93d3d8",
  darkgreen: "a3d39c",
  darkmagenta: "d9a3d4",
  darkred: "e5a3a3",
  darkyellow: "e0d38a",
  darkgray: "b8b8b8",
  lightgray: "e4e4e4",
  gray: "d6d6d6",
  orange: "ffd8a8",
  purple: "e0c8ff",
  pink: "ffd1e6",
  black: "bdbdbd",
  white: "ffffff",
};

/** A highlight mark's color: `#rgb`, `#rrggbb`, or a name; anything else is yellow. */
export function highlightColor(color: unknown): Rgb {
  if (typeof color === "string") {
    const value = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(color.trim())?.[1];
    if (value) return hex(value.length === 3 ? [...value].map((c) => c + c).join("") : value);
    const named = namedHighlights[color.trim().toLowerCase()];
    if (named) return hex(named);
  }
  return hex(namedHighlights.yellow!);
}

/** The same paint moved down by `dy`. */
export function shifted(paint: Paint, dy: number): Paint {
  switch (paint.kind) {
    case "text":
      return { ...paint, baseline: paint.baseline + dy };
    case "line":
      return { ...paint, y1: paint.y1 + dy, y2: paint.y2 + dy };
    case "path":
      return { ...paint, points: paint.points.map(([x, y]) => [x, y + dy] as const) };
    case "shape":
      return { ...paint, steps: paint.steps.map((step): ShapeStep => (step[0] === "h" ? step : step[0] === "c" ? ["c", step[1], step[2] + dy, step[3], step[4] + dy, step[5], step[6] + dy] : [step[0], step[1], step[2] + dy])) };
    default:
      return { ...paint, y: paint.y + dy };
  }
}
