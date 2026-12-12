// Reads a highlight color out of pasted CSS. Only real colors are kept, written as lower-case
// `#rrggbb` (or `#rrggbbaa`), so an attr never holds arbitrary CSS text.

const namedColors: Readonly<Record<string, string>> = Object.fromEntries(
  (
    "aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc bisque ffe4c4 black 000000 " +
    "blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a burlywood deb887 cadetblue 5f9ea0 chartreuse 7fff00 " +
    "chocolate d2691e coral ff7f50 cornflowerblue 6495ed cornsilk fff8dc crimson dc143c cyan 00ffff darkblue 00008b " +
    "darkcyan 008b8b darkgoldenrod b8860b darkgray a9a9a9 darkgreen 006400 darkgrey a9a9a9 darkkhaki bdb76b darkmagenta 8b008b " +
    "darkolivegreen 556b2f darkorange ff8c00 darkorchid 9932cc darkred 8b0000 darksalmon e9967a darkseagreen 8fbc8f " +
    "darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f darkturquoise 00ced1 darkviolet 9400d3 darkyellow 808000 " +
    "deeppink ff1493 deepskyblue 00bfff dimgray 696969 dimgrey 696969 dodgerblue 1e90ff firebrick b22222 floralwhite fffaf0 " +
    "forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc ghostwhite f8f8ff gold ffd700 goldenrod daa520 gray 808080 green 008000 " +
    "greenyellow adff2f grey 808080 honeydew f0fff0 hotpink ff69b4 indianred cd5c5c indigo 4b0082 ivory fffff0 khaki f0e68c " +
    "lavender e6e6fa lavenderblush fff0f5 lawngreen 7cfc00 lemonchiffon fffacd lightblue add8e6 lightcoral f08080 lightcyan e0ffff " +
    "lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 lightsalmon ffa07a " +
    "lightseagreen 20b2aa lightskyblue 87cefa lightslategray 778899 lightslategrey 778899 lightsteelblue b0c4de lightyellow ffffe0 " +
    "lime 00ff00 limegreen 32cd32 linen faf0e6 magenta ff00ff maroon 800000 mediumaquamarine 66cdaa mediumblue 0000cd " +
    "mediumorchid ba55d3 mediumpurple 9370db mediumseagreen 3cb371 mediumslateblue 7b68ee mediumspringgreen 00fa9a " +
    "mediumturquoise 48d1cc mediumvioletred c71585 midnightblue 191970 mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 " +
    "navajowhite ffdead navy 000080 oldlace fdf5e6 olive 808000 olivedrab 6b8e23 orange ffa500 orangered ff4500 orchid da70d6 " +
    "palegoldenrod eee8aa palegreen 98fb98 paleturquoise afeeee palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 " +
    "peru cd853f pink ffc0cb plum dda0dd powderblue b0e0e6 purple 800080 rebeccapurple 663399 red ff0000 rosybrown bc8f8f " +
    "royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 seagreen 2e8b57 seashell fff5ee sienna a0522d " +
    "silver c0c0c0 skyblue 87ceeb slateblue 6a5acd slategray 708090 slategrey 708090 snow fffafa springgreen 00ff7f " +
    "steelblue 4682b4 tan d2b48c teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 violet ee82ee wheat f5deb3 " +
    "white ffffff whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32"
  )
    .match(/\S+ \S+/g)!
    .map((pair) => {
      const [name, hex] = pair.split(" ");
      return [name!, `#${hex}`];
    }),
);

const hex2 = (n: number): string => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, "0");

/** A number, or a percentage of `whole`; undefined when it isn't one. */
function amount(text: string, whole: number): number | undefined {
  // Each string matches one way only, so a long run of digits can't backtrack.
  const match = /^(-?(?:\d+(?:\.\d+)?|\.\d+))(%?)$/.exec(text);
  if (!match) return undefined;
  return match[2] ? (Number(match[1]) / 100) * whole : Number(match[1]);
}

/** Hue/saturation/lightness to red/green/blue, each 0-255. */
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number): number => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number): number => 255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)));
  return [f(0), f(8), f(4)];
}

/** One CSS color value as `#rrggbb` / `#rrggbbaa`, or undefined when it isn't a color. */
export function readColor(value: string): string | undefined {
  const text = value.trim().toLowerCase();
  if (text === "transparent") return "#00000000";
  const named = Object.hasOwn(namedColors, text) ? namedColors[text] : undefined;
  if (named) return named;
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(text)?.[1];
  if (hex) return `#${hex.length <= 4 ? [...hex].map((c) => c + c).join("") : hex}`;
  const fn = /^(rgba?|hsla?)\(([^()]*)\)$/.exec(text);
  if (!fn) return undefined;
  const parts = fn[2]!.split(/[\s,/]+/).filter(Boolean);
  if (parts.length !== 3 && parts.length !== 4) return undefined;
  const alpha = parts[3] === undefined ? 1 : amount(parts[3], 1);
  let rgb: (number | undefined)[];
  if (fn[1]!.startsWith("rgb")) rgb = parts.slice(0, 3).map((p) => amount(p, 255));
  else {
    const h = amount(parts[0]!.replace(/deg$/, ""), 360);
    const s = amount(parts[1]!, 1);
    const l = amount(parts[2]!, 1);
    // hsl() takes percentages for saturation and lightness.
    rgb = h === undefined || s === undefined || l === undefined || !parts[1]!.endsWith("%") || !parts[2]!.endsWith("%") ? [undefined] : hslToRgb(((h % 360) + 360) % 360, Math.min(1, s), Math.min(1, l));
  }
  if (alpha === undefined || rgb.some((c) => c === undefined)) return undefined;
  const opaque = `#${(rgb as number[]).map(hex2).join("")}`;
  return alpha >= 1 ? opaque : `${opaque}${hex2(alpha * 255)}`;
}

/**
 * The highlight color in a CSS background value (`background-color`, the `background` shorthand or
 * Word's `mso-highlight`), or undefined when there is none: no color in it, or white, or transparent.
 */
export function highlightColor(value: string): string | undefined {
  // The shorthand may also hold images, positions and repeat keywords: take its one color, if any.
  const tokens = value.match(/[a-z-]+\([^()]*\)|[^\s()]+/gi) ?? [];
  for (const token of tokens) {
    const color = readColor(token);
    if (color === undefined) continue;
    if (color === "#ffffff" || color === "#ffffffff" || color.endsWith("00") && color.length === 9) return undefined;
    return color;
  }
  return undefined;
}
