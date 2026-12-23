// Scales: where a value lands along an axis, and which round values get a tick there.

import type { DateFormat } from "./spec.ts";

export interface Ticks {
  /** The axis range, widened to the outer ticks. */
  min: number;
  max: number;
  values: number[];
  /** The distance between ticks, for choosing how many decimals to print. */
  step: number;
}

const MAX_TICKS = 50;
/** Tick values stay within this, so rounding outward never overflows. */
const LARGEST_TICK = 1e300;
/** Between these sizes the distance between ticks can be too small for a float to hold accurately. */
const SMALL_VALUES = { from: 1e-308, to: 1e-290 };

/** 1, 2 or 5 times a power of ten, near span / count. */
export function niceStep(span: number, count: number): number {
  const raw = span / Math.max(1, count);
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  // Below about 1e-308 the power of ten underflows to zero, which would make a zero step.
  if (!(magnitude > 0)) return raw;
  const normalized = raw / magnitude;
  const factor = normalized < 1.5 ? 1 : normalized < 3 ? 2 : normalized < 7 ? 5 : 10;
  return factor * magnitude;
}

/** The next 1, 2 or 5 times a power of ten above a nice step. */
export function nextNiceStep(step: number): number {
  const magnitude = 10 ** Math.floor(Math.log10(step));
  if (!(magnitude > 0) || !Number.isFinite(magnitude)) return step * 2;
  const normalized = step / magnitude;
  return (normalized < 1.5 ? 2 : normalized < 3.5 ? 5 : 10) * magnitude;
}

/** Whether two values are only a few float steps apart, too close for round numbers between them to be told apart. */
export function isFloatNoise(min: number, max: number): boolean {
  return max - min <= Math.max(Math.abs(min), Math.abs(max)) * Number.EPSILON * 64;
}

/** Round ticks covering [min, max], about `count` of them. */
export function linearTicks(min: number, max: number, count: number, wholeNumbers = false): Ticks {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1, values: [0, 1], step: 1 };
  const largest = Math.max(Math.abs(min), Math.abs(max));
  if (!wholeNumbers && largest >= SMALL_VALUES.from && largest < SMALL_VALUES.to) {
    // Work them out 100 powers of ten larger, then move the exponents back.
    const larger = linearTicks(min * 1e100, max * 1e100, count);
    const back = (value: number) => {
      const [digits, exponent] = value.toExponential().split("e");
      return Number(`${digits}e${Number(exponent) - 100}`);
    };
    return { min: Math.min(back(larger.min), min), max: Math.max(back(larger.max), max), values: larger.values.map(back), step: back(larger.step) };
  }
  // Keep the span and the rounded outer ticks finite.
  min = Math.max(-LARGEST_TICK, Math.min(LARGEST_TICK, min));
  max = Math.max(-LARGEST_TICK, Math.min(LARGEST_TICK, max));
  if (isFloatNoise(min, max)) {
    const pad = min === 0 ? 1 : Math.abs(min) * 0.1;
    min -= min === 0 ? 0 : pad;
    max += pad;
  }
  let step = niceStep(max - min, count);
  if (wholeNumbers) step = Math.max(1, Math.round(step));
  // Ticks are printed to 15 digits, so a step below the 15th digit of the largest value would repeat them.
  step = Math.max(step, 10 ** (Math.floor(Math.log10(Math.max(Math.abs(min), Math.abs(max)))) - 14));
  while ((max - min) / step > MAX_TICKS) step *= 2;
  // The tolerance keeps float noise from adding a tick; the checks keep the data inside the range.
  let first = Math.floor(min / step + 1e-9) * step;
  let last = Math.ceil(max / step - 1e-9) * step;
  if (first > min) first -= step;
  if (last < max) last += step;
  const values: number[] = [];
  for (let i = 0; i <= MAX_TICKS * 4 && first + i * step <= last + step * 1e-9; i++) {
    const value = clean(first + i * step);
    if (value !== values.at(-1)) values.push(value);
  }
  // Rounding can move an outer tick inside the data when the span is tiny next to the values.
  return { min: Math.min(clean(first), min), max: Math.max(clean(last), max), values, step };
}

/** Removes float noise such as 0.30000000000000004. */
function clean(value: number): number {
  // The smallest floats hold fewer than 15 digits, and multiples of a step are exact there.
  if (Math.abs(value) < 2 ** -1022) return value === 0 ? 0 : value;
  const rounded = Number(value.toPrecision(15));
  return rounded === 0 ? 0 : rounded;
}

/** Powers of ten covering [min, max] (both above zero), with 2 and 5 between when there are few. */
export function logTicks(min: number, max: number): Ticks {
  const low = Math.floor(Math.log10(min));
  let high = Math.ceil(Math.log10(max));
  if (high === low) high++;
  const values: number[] = [];
  const decades = high - low;
  const stride = Math.ceil(decades / 12);
  for (let e = low; e <= high; e += stride) {
    values.push(clean(10 ** e));
    if (decades <= 2 && e < high) values.push(clean(2 * 10 ** e), clean(5 * 10 ** e));
  }
  return { min: clean(10 ** low), max: clean(10 ** high), values, step: 1 };
}

export interface TimeTicks extends Ticks {
  /** How tick labels read at this spacing. */
  format: DateFormat;
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Fixed spacings in milliseconds; months and years step through the calendar instead.
const FIXED: readonly { span: number; format: DateFormat }[] = [
  { span: SECOND, format: "HH:mm:ss" },
  { span: 5 * SECOND, format: "HH:mm:ss" },
  { span: 15 * SECOND, format: "HH:mm:ss" },
  { span: 30 * SECOND, format: "HH:mm:ss" },
  { span: MINUTE, format: "HH:mm" },
  { span: 5 * MINUTE, format: "HH:mm" },
  { span: 15 * MINUTE, format: "HH:mm" },
  { span: 30 * MINUTE, format: "HH:mm" },
  { span: HOUR, format: "HH:mm" },
  { span: 3 * HOUR, format: "HH:mm" },
  { span: 6 * HOUR, format: "YYYY-MM-DD HH:mm" },
  { span: 12 * HOUR, format: "YYYY-MM-DD HH:mm" },
  { span: DAY, format: "MMM D" },
  { span: 2 * DAY, format: "MMM D" },
  { span: 7 * DAY, format: "MMM D" },
];
const MONTH_STEPS = [1, 3, 6] as const;

/** Ticks on round calendar boundaries (midnight, month starts, years) covering [min, max]. */
export function timeTicks(min: number, max: number, count: number): TimeTicks {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: DAY, values: [0], step: DAY, format: "auto" };
  if (min === max) {
    min -= DAY;
    max += DAY;
  }
  const span = max - min;
  const target = span / Math.max(1, count);
  for (const fixed of FIXED) {
    if (fixed.span >= target) {
      const values: number[] = [];
      for (let t = Math.ceil(min / fixed.span) * fixed.span; t <= max; t += fixed.span) values.push(t);
      if (values.length === 0) values.push(min);
      return { min, max, values, step: fixed.span, format: fixed.format };
    }
  }
  for (const months of MONTH_STEPS) {
    if (months * 30 * DAY >= target) return { min, max, values: monthTicks(min, max, months), step: months * 30 * DAY, format: "MMM YYYY" };
  }
  const years = Math.max(1, niceStep(span / (365.25 * DAY), count));
  return { min, max, values: monthTicks(min, max, Math.round(years) * 12), step: years * 365.25 * DAY, format: "YYYY" };
}

function monthTicks(min: number, max: number, months: number): number[] {
  const start = new Date(min);
  let year = start.getUTCFullYear();
  let month = Math.ceil(start.getUTCMonth() / months) * months;
  if (months >= 12) {
    const years = months / 12;
    year = Math.ceil(year / years) * years;
    month = 0;
  }
  const values: number[] = [];
  for (let guard = 0; guard < 1_000; guard++) {
    const time = Date.UTC(year, month, 1);
    if (time > max) break;
    if (time >= min) values.push(time);
    month += months;
  }
  return values;
}

/** A continuous scale from a domain to pixel positions. */
export interface ContinuousScale {
  kind: "linear" | "log" | "time";
  ticks: Ticks | TimeTicks;
  map(value: number): number;
}

export function continuousScale(kind: "linear" | "log" | "time", ticks: Ticks, from: number, to: number): ContinuousScale {
  if (kind === "log") {
    const low = Math.log10(ticks.min);
    const span = Math.log10(ticks.max) - low || 1;
    return { kind, ticks, map: (value) => from + ((Math.log10(value) - low) / span) * (to - from) };
  }
  const span = ticks.max - ticks.min || 1;
  return { kind, ticks, map: (value) => from + ((value - ticks.min) / span) * (to - from) };
}
