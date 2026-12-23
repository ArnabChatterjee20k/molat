// Pie and donut charts: one whole split into at most six slices, the rest folded into "Other".
// Slices are separated by a 2px gap in the surface colour and labelled with their share when the
// label fits inside.

import { type GroupedData, groupRows, OTHER_SLOT } from "../prepare.ts";
import type { ChartSpec } from "../spec.ts";
import { el, isolate, num, textEl, textWidth, tooltip } from "../svg.ts";
import type { Table } from "../table.ts";
import { inkOn } from "../theme.ts";
import { tooLargeNote } from "./bars.ts";
import { addHoverMark, type ChartContext, type ChartPlan, emptyPlot, type LegendItem } from "./frame.ts";

const MAX_SLICES = 6;
const LABEL_SIZE = 11;

interface Slice {
  label: string;
  value: number;
  isFoldedRest: boolean;
  share: number;
  color: string;
}

export function slicePlan(table: Table, spec: ChartSpec, context: ChartContext, isDonut: boolean): ChartPlan {
  const data: GroupedData = groupRows(
    table,
    { ...spec, sort: spec.sort ?? { by: "y", order: "desc" }, filter: spec.filter },
    { maxSeries: 1, maxCategories: MAX_SLICES, foldCategories: true, singleValue: true },
  );
  const values = data.series[0]?.values ?? [];
  let dropped = data.nonPositiveFolded;
  const kept: Pick<Slice, "label" | "value" | "isFoldedRest">[] = [];
  data.categories.forEach((category, c) => {
    const value = values[c];
    if (value == null) return;
    if (value <= 0) {
      dropped++;
      return;
    }
    kept.push({ label: context.formatX(category.value, data.xKind), value, isFoldedRest: category.isFoldedRest === true });
  });
  const total = kept.reduce((sum, slice) => sum + slice.value, 0);
  let slot = 0;
  const slices: Slice[] = kept.map((slice) => ({
    ...slice,
    share: total === 0 ? 0 : slice.value / total,
    color: context.colorOf({ name: slice.label, slot: slice.isFoldedRest ? OTHER_SLOT : slot++ }, kept.length),
  }));
  const percent = (share: number) => `${num(share * 100 >= 10 ? Math.round(share * 100) : Math.round(share * 1000) / 10)}%`;
  const legend: LegendItem[] = slices.map((slice) => ({ name: slice.label, color: slice.color, shape: "square" }));
  const largest = slices[0];
  const notes = [...(dropped > 0 ? [`${dropped} ${dropped === 1 ? "value" : "values"} at or below zero left out.`] : []), ...tooLargeNote(data)];
  return {
    legend,
    legendDefault: "right",
    summary:
      slices.length === 0
        ? `${isDonut ? "Donut" : "Pie"} chart of ${isolate(data.valueName)}, no values above zero.`
        : `${isDonut ? "Donut" : "Pie"} chart of ${isolate(data.valueName)} by ${isolate(data.x.name)}, ${slices.length} slices totalling ${context.formatValue(total, data.valueKind)}. Largest: ${isolate(largest!.label)} at ${percent(largest!.share)}.`,
    table: {
      columns: [data.x.name, data.valueName, "Share"],
      numeric: [false, true, true],
      rows: slices.map((slice) => [slice.label, context.formatValue(slice.value, data.valueKind), percent(slice.share)]),
      totalRows: slices.length,
    },
    notes,
    draw(box) {
      if (slices.length === 0) return emptyPlot(box, context.theme);
      const { theme } = context;
      const r = Math.max(10, Math.min(box.width, box.height) / 2 - 4);
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      const inner = isDonut ? r * 0.6 : 0;
      const parts: string[] = [];
      const labels: string[] = [];
      let angle = 0;
      for (const slice of slices) {
        const sweep = slice.share * Math.PI * 2;
        const d = arcPath(cx, cy, r, inner, angle, angle + sweep);
        parts.push(el("path", { d, fill: slice.color, "fill-rule": "evenodd", stroke: theme.surface, "stroke-width": 2, "stroke-linejoin": "round" }, tooltip(`${slice.label}: ${context.formatValue(slice.value, data.valueKind)} (${percent(slice.share)})`)));
        const anchorAngle = angle + sweep / 2;
        const anchorRadius = isDonut ? (r + inner) / 2 : r * 0.65;
        addHoverMark(context, {
          x: cx + Math.sin(anchorAngle) * anchorRadius - 2,
          y: cy - Math.cos(anchorAngle) * anchorRadius - 2,
          width: 4,
          height: 4,
          heading: slice.label,
          lines: [{ text: `${context.formatValue(slice.value, data.valueKind)} (${percent(slice.share)})`, color: slice.color }],
          sector: { cx, cy, inner, outer: r, from: angle, to: angle + sweep },
        });
        if (spec.labels !== false) {
          const text = percent(slice.share);
          const mid = angle + sweep / 2;
          const radius = isDonut ? (r + inner) / 2 : r * 0.65;
          const room = sweep * radius;
          const thickness = isDonut ? r - inner : r;
          if (room >= textWidth(text, LABEL_SIZE) + 8 && thickness >= LABEL_SIZE + 6) {
            labels.push(textEl(text, { x: cx + Math.sin(mid) * radius, y: cy - Math.cos(mid) * radius + 4, "text-anchor": "middle", "font-size": LABEL_SIZE, "font-weight": 600, fill: inkOn(slice.color) }));
          }
        }
        angle += sweep;
      }
      if (isDonut) {
        const totalText = context.formatValue(total, data.valueKind, { compact: true });
        const size = Math.min(28, (inner * 1.4) / Math.max(1, totalText.length * 0.6));
        labels.push(textEl(totalText, { x: cx, y: cy + size * 0.35, "text-anchor": "middle", "font-size": num(size), "font-weight": 600, fill: theme.textPrimary }));
      }
      return el("g", {}, ...parts) + (labels.length > 0 ? el("g", { "aria-hidden": "true" }, ...labels) : "");
    },
  };
}

/** A ring sector (or pie wedge when `inner` is 0) from angle a0 to a1, clockwise from 12 o'clock. */
function arcPath(cx: number, cy: number, r: number, inner: number, a0: number, a1: number): string {
  const full = a1 - a0 >= Math.PI * 2 - 1e-9;
  if (full) {
    // Two half arcs, since one arc cannot start and end at the same point.
    const outer = `M${num(cx)} ${num(cy - r)}A${num(r)} ${num(r)} 0 1 1 ${num(cx)} ${num(cy + r)}A${num(r)} ${num(r)} 0 1 1 ${num(cx)} ${num(cy - r)}Z`;
    if (inner === 0) return outer;
    return `${outer}M${num(cx)} ${num(cy - inner)}A${num(inner)} ${num(inner)} 0 1 0 ${num(cx)} ${num(cy + inner)}A${num(inner)} ${num(inner)} 0 1 0 ${num(cx)} ${num(cy - inner)}Z`;
  }
  const point = (radius: number, angle: number) => `${num(cx + Math.sin(angle) * radius)} ${num(cy - Math.cos(angle) * radius)}`;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  if (inner === 0) return `M${num(cx)} ${num(cy)}L${point(r, a0)}A${num(r)} ${num(r)} 0 ${large} 1 ${point(r, a1)}Z`;
  return `M${point(r, a0)}A${num(r)} ${num(r)} 0 ${large} 1 ${point(r, a1)}L${point(inner, a1)}A${num(inner)} ${num(inner)} 0 ${large} 0 ${point(inner, a0)}Z`;
}
