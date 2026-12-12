// Colours for light and dark surfaces. The categorical order is the colour-blind-safe mechanism:
// adjacent slots stay apart under each kind of colour vision deficiency, in both modes.

export type ThemeName = "light" | "dark";

export interface ChartTheme {
  surface: string;
  textPrimary: string;
  textSecondary: string;
  grid: string;
  axis: string;
  /** Categorical slots, used in this order and never cycled. */
  series: readonly string[];
  /** De-emphasised marks: the "Other" series and non-highlighted series. */
  muted: string;
  /** Sequential ramp, low to high, for heatmap classes. */
  sequential: readonly string[];
  /** Ordinal ramp, each step clear of the surface, for ordered series. */
  ordinal: readonly string[];
}

export const LIGHT_THEME: ChartTheme = {
  surface: "#ffffff",
  textPrimary: "#191919",
  textSecondary: "#666666",
  grid: "#e7e7e7",
  axis: "#c2c2c2",
  // Orange, aqua, yellow and magenta are a step darker than the reference palette, so every series
  // mark reaches 3:1 against the surface; the set still passes the palette validator.
  series: ["#257de0", "#d9601c", "#009b7c", "#b88200", "#d6578d", "#008a17", "#6a4ce2", "#ec4647"],
  muted: "#8a8a8a",
  sequential: ["#cce3fd", "#9dc8f7", "#6aabf1", "#338ced", "#2370cd", "#1757ac", "#0e3d7e"],
  ordinal: ["#338ced", "#257de0", "#1b64be", "#1757ac", "#0f4a96", "#0e3d7e"],
};

export const DARK_THEME: ChartTheme = {
  surface: "#191919",
  textPrimary: "#efefef",
  textSecondary: "#9c9c9c",
  grid: "#303030",
  axis: "#474747",
  series: ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"],
  muted: "#6e6e6e",
  // On a dark surface, low values recede toward the surface.
  sequential: ["#0e3d7e", "#1757ac", "#2370cd", "#338ced", "#6aabf1", "#9dc8f7", "#cce3fd"],
  ordinal: ["#2370cd", "#338ced", "#6aabf1", "#9dc8f7", "#b6d5f8", "#cce3fd"],
};

export function themeOf(name: ThemeName): ChartTheme {
  return name === "dark" ? DARK_THEME : LIGHT_THEME;
}

const LIGHT_INK = "#ffffff";
const DARK_INK = "#0b0b0b";

/** White or near-black, whichever has the higher WCAG contrast against a fill of this colour. */
export function inkOn(fill: string): string {
  const fillLuminance = luminance(fill);
  const against = (ink: string) => {
    const inkLuminance = luminance(ink);
    return (Math.max(inkLuminance, fillLuminance) + 0.05) / (Math.min(inkLuminance, fillLuminance) + 0.05);
  };
  return against(LIGHT_INK) >= against(DARK_INK) ? LIGHT_INK : DARK_INK;
}

/** WCAG relative luminance of a #rrggbb colour. */
function luminance(color: string): number {
  const channel = (offset: number) => {
    const value = Number.parseInt(color.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}
