// Number and date text for axes, labels and tables. Written out by hand rather than through Intl so
// every runtime prints the same characters and snapshots stay stable.

import type { DateFormat, NumberFormat } from "./spec.ts";

/** How a column's values read: its type and, for currency, its symbol. */
export interface ValueKind {
  type: "number" | "percent" | "currency" | "date" | "category";
  unit?: string;
  /** Whole numbers from 1000 to 2999, such as a Year column: printed without a group separator. */
  isYearLike?: boolean;
  /** For dates: the coarsest format that still tells the column's values apart. */
  dateFormat?: DateFormat;
}

const COMPACT = [
  { limit: 1e12, suffix: "T" },
  { limit: 1e9, suffix: "B" },
  { limit: 1e6, suffix: "M" },
  { limit: 1e3, suffix: "K" },
];

/** A number with thousands separators and at most `decimals` fraction digits, trailing zeros trimmed. */
export function plainNumber(value: number, decimals?: number, keepZeros = false): string {
  if (!Number.isFinite(value)) return "";
  if (!keepZeros && Number.isInteger(value) && Math.abs(value) < 1000) return String(value);
  const places = decimals ?? autoDecimals(value);
  const abs = Math.abs(value);
  if (abs >= 1e21) return `${value < 0 ? "-" : ""}${abs.toExponential(2)}`;
  let fixed = abs.toFixed(places);
  if (!keepZeros && fixed.includes(".")) fixed = fixed.replace(/0+$/, "").replace(/\.$/, "");
  const [whole, fraction] = fixed.split(".");
  const grouped = whole!.replace(/\B(?=(\d{3})+$)/g, ",");
  const text = fraction ? `${grouped}.${fraction}` : grouped;
  return value < 0 && /[1-9]/.test(text) ? `-${text}` : text;
}

function autoDecimals(value: number): number {
  const abs = Math.abs(value);
  if (abs >= 100 || abs === 0) return 0;
  if (abs >= 1) return 2;
  // Two significant digits for small fractions.
  return Math.min(10, 1 - Math.floor(Math.log10(abs)));
}

/** 12.9K, 4.2M. */
export function compactNumber(value: number, decimals = 1): string {
  const abs = Math.abs(value);
  const scale = 10 ** decimals;
  // Units run largest first; a value that rounds to 1000 of one unit takes the next one up.
  for (let i = 0; i < COMPACT.length; i++) {
    const { limit, suffix } = COMPACT[i]!;
    if (abs < limit) continue;
    const larger = COMPACT[i - 1];
    if (larger && Math.round((abs / limit) * scale) / scale >= 1000) return `${plainNumber(value / larger.limit, decimals)}${larger.suffix}`;
    return `${plainNumber(value / limit, decimals)}${suffix}`;
  }
  if (Math.round(abs * scale) / scale >= 1000) return `${plainNumber(value / 1000, decimals)}K`;
  return plainNumber(value, abs >= 1 ? decimals : undefined);
}

export interface NumberTextOptions {
  /** Shorten large numbers (12.9K) from `compactFrom` up, 10,000 unless given. */
  compact?: boolean;
  compactFrom?: number;
  decimals?: number;
  /** Write the number as 1.23e+21, with this many digits after the point. */
  exponentDigits?: number;
}

/** A value as a label, in the spec's number format or the column's own style. */
/** The text for a value past the largest number, such as a sum that overflowed. */
export const TOO_LARGE = "too large";

export function formatNumber(value: number, kind: ValueKind, format: NumberFormat = {}, options: NumberTextOptions = {}): string {
  if (Number.isNaN(value)) return "";
  if (!Number.isFinite(value)) return TOO_LARGE;
  const decimals = format.decimals ?? options.decimals;
  const style = format.style ?? "auto";
  const plain = (each: number) => (options.exponentDigits === undefined || format.decimals !== undefined || each === 0 ? plainNumber(each, decimals) : each.toExponential(options.exponentDigits));
  if (style === "plain") return plain(value);
  if (style === "compact") return compactNumber(value, decimals);
  if (style === "percent") return `${plain(value)}%`;
  const from = options.compact ? (options.compactFrom ?? 10_000) : Number.POSITIVE_INFINITY;
  if (style === "currency") return currency(value, format.currency ?? kind.unit ?? "$", plain, decimals, from);
  if (kind.type === "percent") return `${plain(value)}%`;
  if (kind.type === "currency") return currency(value, kind.unit ?? "$", plain, decimals, from);
  if (kind.isYearLike && Number.isInteger(value)) return String(value);
  if (Math.abs(value) >= from) return compactNumber(value, decimals);
  // Half a year, such as the edge of a histogram bin: no separator either.
  return kind.isYearLike ? plain(value).replaceAll(",", "") : plain(value);
}

function currency(value: number, symbol: string, plain: (value: number) => string, decimals: number | undefined, compactFrom: number): string {
  const amount = Math.abs(value) >= compactFrom ? compactNumber(Math.abs(value), decimals) : plain(Math.abs(value));
  return `${value < 0 && amount !== "0" ? "-" : ""}${symbol}${amount}`;
}

/**
 * Labels for rising values `step` apart, written by `text` with the `usual` options. Where two neighbours would read
 * the same, all of them get the digits the step needs. A spec that fixes its own decimals or a compact style keeps
 * what it asked for.
 */
export function distinctLabels(values: readonly number[], step: number, text: (value: number, options: NumberTextOptions) => string, usual: NumberTextOptions = {}): string[] {
  const written = (options: NumberTextOptions) => values.map((value) => text(value, options));
  // "2,002" and "2002" are the same number to a reader.
  const digits = (label: string) => label.replaceAll(",", "");
  const isDistinct = (labels: readonly string[]) => labels.every((label, i) => i === 0 || digits(label) !== digits(labels[i - 1]!));
  const labels = written(usual);
  if (isDistinct(labels)) return labels;
  const largest = values.reduce((high, value) => Math.max(high, Math.abs(value)), 0);
  const stepExponent = Math.floor(Math.log10(step) + 1e-9);
  // Outside this range plain digits are mostly zeros.
  const isPlain = largest >= 1e-6 && largest < 1e21;
  const finer = written(isPlain ? { decimals: Math.max(0, Math.min(20, -stepExponent)) } : { exponentDigits: Math.max(0, Math.min(16, Math.floor(Math.log10(largest)) - stepExponent)) });
  if (isDistinct(finer)) return finer;
  // A step of a few float steps is no round number: every digit it takes to tell two numbers apart.
  const exact = written({ exponentDigits: 16 });
  return isDistinct(exact) ? exact : labels;
}

/** Fraction digits that tell apart ticks `step` apart: 0.25 needs 2. */
export function decimalsForStep(step: number): number {
  if (!(step > 0) || step >= 1) return 0;
  return Math.min(10, Math.max(0, -Math.floor(Math.log10(step) + 1e-9)));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** A UTC timestamp as text. "auto" shows the time only when there is one. */
export function formatDate(time: number, format: DateFormat = "auto"): string {
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return "";
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const d = date.getUTCDate();
  const hh = pad(date.getUTCHours());
  const mm = pad(date.getUTCMinutes());
  const iso = `${pad(y, 4)}-${pad(m + 1)}-${pad(d)}`;
  switch (format) {
    case "YYYY-MM-DD":
      return iso;
    case "YYYY-MM":
      return `${pad(y, 4)}-${pad(m + 1)}`;
    case "YYYY":
      return String(y);
    case "MMM YYYY":
      return `${MONTHS[m]} ${y}`;
    case "MMM D":
      return `${MONTHS[m]} ${d}`;
    case "D MMM YYYY":
      return `${d} ${MONTHS[m]} ${y}`;
    case "YYYY-MM-DD HH:mm":
      return `${iso} ${hh}:${mm}`;
    case "HH:mm":
      return `${hh}:${mm}`;
    case "HH:mm:ss":
      return `${hh}:${mm}:${pad(date.getUTCSeconds())}`;
    default:
      return time % 86_400_000 === 0 ? iso : `${iso} ${hh}:${mm}`;
  }
}
