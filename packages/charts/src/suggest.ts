// suggestChart: good default charts for a table, from its column types alone.

import { CHART_SPEC_VERSION, type ChartSpec } from "./spec.ts";
import { kindOf } from "./prepare.ts";
import type { Column, Table } from "./table.ts";

export interface ChartSuggestion {
  spec: ChartSpec;
  /** Why this chart fits, in one plain sentence. */
  reason: string;
}

const DISTINCT_SCAN = 1_000;

function distinctCount(column: Column): number {
  const seen = new Set<string | number>();
  for (const value of column.values) {
    if (value == null) continue;
    seen.add(value);
    if (seen.size > DISTINCT_SCAN) break;
  }
  return seen.size;
}

/**
 * Charts that suit the table, best first, ending with the table view. Dates or years with numbers
 * suggest a line; labels with numbers suggest columns or bars; two or three numbers suggest a
 * scatter or bubble chart; one number suggests a KPI or a histogram.
 */
export function suggestChart(table: Table, options: { limit?: number } = {}): ChartSuggestion[] {
  const limit = Math.max(1, options.limit ?? 3);
  const spec = (fields: Omit<ChartSpec, "version">): ChartSpec => ({ version: CHART_SPEC_VERSION, ...fields });
  const suggestions: ChartSuggestion[] = [];
  const add = (suggestion: ChartSuggestion) => {
    if (suggestions.length < limit) suggestions.push(suggestion);
  };

  const measures = table.columns.filter((column) => column.type === "number" || column.type === "percent" || column.type === "currency");
  const years = measures.filter((column) => kindOf(column).isYearLike);
  const values = measures.filter((column) => !years.includes(column));
  const times = [...table.columns.filter((column) => column.type === "date"), ...years];
  const labels = table.columns
    .filter((column) => column.type === "category")
    .map((column) => ({ column, distinct: distinctCount(column) }))
    .filter(({ distinct }) => distinct > 1 && distinct <= 200)
    .sort((a, b) => a.distinct - b.distinct);

  if (table.rowCount > 0) {
    const time = times[0];
    if (time && values.length > 0) {
      const y = values.slice(0, 4).map((column) => column.name);
      const group = labels.find(({ distinct }) => distinct <= 8);
      if (values.length === 1 && group) {
        add({ spec: spec({ type: "line", x: time.name, y, series: group.column.name }), reason: `${values[0]!.name} over ${time.name}, one line per ${group.column.name}.` });
      }
      add({ spec: spec({ type: "line", x: time.name, y }), reason: `${y.join(", ")} change over ${time.name}.` });
      if (values.length === 1) {
        add({ spec: spec({ type: "kpi", x: time.name, y }), reason: `The latest ${values[0]!.name}, with its change and trend.` });
        add({ spec: spec({ type: "area", x: time.name, y }), reason: `${values[0]!.name} over ${time.name}, as an area.` });
      }
    }
    const label = labels.find(({ distinct }) => distinct <= 50);
    if (label && values.length > 0) {
      // One measure per suggestion: measures of different scale never share an axis.
      const y = [values[0]!.name];
      const second = labels.find((other) => other !== label && other.distinct <= 8);
      const averageLength = averageLabelLength(label.column);
      const isShort = label.distinct <= 12 && averageLength <= 10;
      if (second) {
        add({ spec: spec({ type: "column", x: label.column.name, y, series: second.column.name, stack: "stacked" }), reason: `${y[0]} by ${label.column.name}, stacked by ${second.column.name}.` });
      }
      add(
        isShort
          ? { spec: spec({ type: "column", x: label.column.name, y }), reason: `Compare ${y[0]} across ${label.distinct} ${label.column.name} values.` }
          : { spec: spec({ type: "bar", x: label.column.name, y, sort: { by: "y", order: "desc" } }), reason: `Rank ${label.distinct} ${label.column.name} values by ${y[0]}.` },
      );
      const other = labels.find((each) => each !== label && each.distinct <= 50);
      if (other && values.length >= 1 && label.distinct > 8 && other.distinct > 8) {
        add({ spec: spec({ type: "heatmap", x: label.column.name, series: other.column.name, y: [values[0]!.name] }), reason: `${values[0]!.name} for every ${label.column.name} and ${other.column.name}.` });
      }
    }
    if (values.length >= 2 && !time) {
      add({ spec: spec({ type: "scatter", x: values[0]!.name, y: [values[1]!.name] }), reason: `How ${values[1]!.name} relates to ${values[0]!.name}.` });
      if (values.length >= 3) {
        add({ spec: spec({ type: "bubble", x: values[0]!.name, y: [values[1]!.name], size: values[2]!.name }), reason: `${values[1]!.name} against ${values[0]!.name}, sized by ${values[2]!.name}.` });
      }
    }
    if (values.length >= 1 && !time && !label) {
      if (table.rowCount === 1) add({ spec: spec({ type: "kpi", y: [values[0]!.name] }), reason: `A single ${values[0]!.name} value.` });
      else add({ spec: spec({ type: "histogram", x: values[0]!.name }), reason: `How ${values[0]!.name} values are spread.` });
    }
  }
  suggestions.push({ spec: spec({ type: "table" }), reason: "Every value, as a table." });
  return suggestions;
}

function averageLabelLength(column: Column): number {
  let total = 0;
  let count = 0;
  for (const value of column.values) {
    if (typeof value !== "string") continue;
    total += value.length;
    if (++count >= DISTINCT_SCAN) break;
  }
  return count === 0 ? 0 : total / count;
}
