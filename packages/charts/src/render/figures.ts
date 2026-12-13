// KPI: one number in a stat tile, with its change from the previous x value and a trend line
// when the spec names an x column.

import { ChartError } from "../error.ts";
import { columnsByName, groupRows, kindOf, requireNumeric, selectRows } from "../prepare.ts";
import type { ChartSpec } from "../spec.ts";
import { plainNumber } from "../format.ts";
import { isolate, textEl } from "../svg.ts";
import type { Table } from "../table.ts";
import { type ChartContext, type ChartPlan, emptyPlot } from "./frame.ts";
import { sparkline } from "./lines.ts";

export function kpiPlan(table: Table, spec: ChartSpec, context: ChartContext): ChartPlan {
  const aggregate = spec.aggregate ?? "sum";
  let value: number | null = null;
  let previous: number | null = null;
  let previousLabel = "";
  let trend: (number | null)[] = [];
  let name: string;
  let kind;
  if (spec.x !== undefined) {
    const data = groupRows(table, { ...spec, series: undefined }, { maxSeries: 1, maxCategories: Number.POSITIVE_INFINITY, singleValue: true });
    const values = data.series[0]?.values ?? [];
    const present = values.map((v, i) => [v, i] as const).filter(([v]) => v != null);
    value = present.at(-1)?.[0] ?? null;
    const before = present.at(-2);
    if (before) {
      previous = before[0];
      previousLabel = context.formatX(data.categories[before[1]]!.value, data.xKind);
    }
    trend = values;
    name = data.valueName;
    kind = data.valueKind;
  } else {
    const columns = columnsByName(table);
    const rows = selectRows(table, columns, spec.filter);
    if (aggregate === "count" && spec.y === undefined) {
      value = rows.length;
      name = "Count";
      kind = { type: "number" as const };
    } else {
      const column = requireNumeric(columns, spec.y?.[0], "y");
      name = column.name;
      kind = aggregate === "count" ? { type: "number" as const } : kindOf(column);
      let sum = 0;
      let count = 0;
      let low = Infinity;
      let high = -Infinity;
      for (const row of rows) {
        const v = column.values[row];
        if (aggregate === "count") {
          count++;
          continue;
        }
        if (v == null) continue;
        sum += v;
        count++;
        low = Math.min(low, v);
        high = Math.max(high, v);
      }
      if (aggregate === "none") throw new ChartError("invalid_spec", "A KPI without an x column combines rows, so its aggregate cannot be \"none\".");
      value = count === 0 ? null : aggregate === "count" ? count : aggregate === "mean" ? sum / count : aggregate === "min" ? low : aggregate === "max" ? high : sum;
    }
  }
  const label = spec.title ?? name;
  const valueText = value == null ? "No data" : context.formatValue(value, kind, { compact: Math.abs(value) >= 100_000 });
  let delta = "";
  if (value != null && previous != null && previous !== 0) {
    const change = ((value - previous) / Math.abs(previous)) * 100;
    delta = `${change > 0 ? "▲ +" : change < 0 ? "▼ " : ""}${plainNumber(change, 1)}% vs ${previousLabel}`;
  }
  return {
    legend: [],
    legendDefault: "none",
    summary: `${isolate(label)}: ${valueText}${delta ? `, ${delta.replace(/^[▲▼] /, "")}` : ""}.`,
    table: { columns: ["Measure", "Value"], numeric: [false, true], rows: [[label, valueText], ...(delta ? [["Change", delta.replace(/^[▲▼] /, "")]] : [])], totalRows: delta ? 2 : 1 },
    notes: [],
    draw(box) {
      const { theme } = context;
      if (value == null) return emptyPlot(box, theme);
      const size = Math.max(20, Math.min(48, box.height * 0.42, (box.width / Math.max(1, valueText.length)) * 1.6));
      const parts = [textEl(valueText, { x: box.x, y: box.y + size, "font-size": Math.round(size), "font-weight": 600, fill: theme.textPrimary })];
      let y = box.y + size + 8;
      if (delta) {
        parts.push(textEl(delta, { x: box.x, y: y + 12, "font-size": 12, fill: theme.textSecondary }));
        y += 20;
      }
      const room = box.y + box.height - y;
      if (trend.length > 1 && room >= 24) {
        parts.push(sparkline(trend, { x: box.x, y: y + 4, width: box.width, height: Math.min(48, room - 4) }, context.colorOf({ name, slot: 0 }, 1), context));
      }
      return parts.join("");
    },
  };
}
