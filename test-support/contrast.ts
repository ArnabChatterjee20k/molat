// Colour maths for the contrast tests: WCAG 2.x contrast, alpha compositing, and light-dark() pairs.
export type Rgb = readonly [number, number, number];
export interface Paint {
  readonly color: Rgb;
  readonly alpha: number;
}

/** Reads `#rrggbb` or `rgb(r g b)` / `rgb(r g b / a)`. */
export function parsePaint(value: string): Paint {
  const text = value.trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(text);
  if (hex) return { color: [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)) as unknown as Rgb, alpha: 1 };
  const rgb = /^rgb\((\d+) (\d+) (\d+)(?: \/ ([\d.]+))?\)$/.exec(text);
  if (!rgb) throw new Error(`Not a colour this test reads: ${value}`);
  return { color: [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])], alpha: rgb[4] === undefined ? 1 : Number(rgb[4]) };
}

/** What `light-dark(a, b)` gives for a scheme; any other value is the same in both. */
export function resolveLightDark(value: string, scheme: "light" | "dark"): string {
  const pair = /^light-dark\(\s*(.+?)\s*,\s*(.+)\s*\)$/.exec(value.trim());
  return pair ? (scheme === "light" ? pair[1]! : pair[2]!) : value.trim();
}

/** `top` painted over an opaque colour. */
export function over(top: Paint, below: Rgb): Rgb {
  return [0, 1, 2].map((i) => top.color[i]! * top.alpha + below[i]! * (1 - top.alpha)) as unknown as Rgb;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((v) => {
    const channel = v / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

export const white: Rgb = [255, 255, 255];
/** The dark surface the elements stylesheet uses; a dark host page is taken to look like it. */
export const darkSurface: Rgb = [0x1f, 0x1f, 0x23];

/** Every way the three review marks can stack under suggestion text, innermost last. Each entry is the backgrounds painted, outermost first, and which mark's text it is. */
export function reviewStacks(): { layers: ("comment" | "insertion" | "deletion")[]; text: "insertion" | "deletion" }[] {
  const out: { layers: ("comment" | "insertion" | "deletion")[]; text: "insertion" | "deletion" }[] = [];
  for (const withComment of [false, true]) {
    for (const suggestions of [["insertion"], ["deletion"], ["insertion", "deletion"], ["deletion", "insertion"]] as const) {
      out.push({ layers: [...(withComment ? (["comment"] as const) : []), ...suggestions], text: suggestions[suggestions.length - 1]! });
    }
  }
  return out;
}
