// Heatmap: x values across, series values down, each cell shaded by its value in one of seven
// steps of a single-hue ramp, with a legend naming each step's range.

import { groupRows } from "../prepare.ts";
import type { ChartSpec } from "../spec.ts";
import { el, fitText, isolate, textEl, textWidth, tooltip } from "../svg.ts";
import type { Table } from "../table.ts";
import { inkOn } from "../theme.ts";
import { AXIS_SIZE, bandLabels } from "./axes.ts";
import { groupedTable, omittedNote } from "./bars.ts";
import { addHoverMarks, type ChartContext, type HoverMark, type ChartPlan, emptyPlot, type LegendItem } from "./frame.ts";

const MAX_SIDE = 50;

export function heatmapPlan(table: Table, spec: ChartSpec, context: ChartContext): ChartPlan {
  const data = groupRows(table, spec, { maxSeries: MAX_SIDE, maxCategories: MAX_SIDE, singleValue: true });
  const steps = context.theme.sequential;
  let low = Infinity;
  let high = -Infinity;
  for (const series of data.series) for (const value of series.values) if (value != null) {
    if (value < low) low = value;
    if (value > high) high = value;
  }
  const hasValues = low !== Infinity;
  const span = high - low;
  const classOf = (value: number) => (span === 0 ? steps.length - 1 : Math.min(steps.length - 1, Math.floor(((value - low) / span) * steps.length)));
  const bound = (i: number) => low + (span * i) / steps.length;
  const legend: LegendItem[] = hasValues
    ? steps.map((color, i) => ({
        name: span === 0 ? context.formatValue(low, data.valueKind, { compact: true }) : `${context.formatValue(bound(i), data.valueKind, { compact: true })}–${context.formatValue(bound(i + 1), data.valueKind, { compact: true })}`,
        color,
        shape: "square" as const,
      })).slice(span === 0 ? steps.length - 1 : 0)
    : [];
  const rowsName = spec.series ?? data.valueName;
  return {
    legend,
    legendDefault: "bottom",
    summary: hasValues
      ? `Heatmap of ${isolate(data.valueName)} by ${isolate(data.x.name)} and ${isolate(rowsName)}: ${data.categories.length} columns, ${data.series.length} rows, values from ${context.formatValue(low, data.valueKind)} to ${context.formatValue(high, data.valueKind)}.`
      : `Heatmap of ${isolate(data.valueName)}, no values.`,
    table: groupedTable(data, context),
    notes: omittedNote(data),
    draw(box) {
      if (!hasValues) return emptyPlot(box, context.theme);
      const { theme } = context;
      const rowLabels = data.series.map((series) => series.name);
      const labelRoom = Math.min(box.width * 0.3, Math.max(...rowLabels.map((label) => textWidth(label, AXIS_SIZE))) + 4);
      const plot = { x: box.x + labelRoom + 8, y: box.y + 2, width: 0, height: 0 };
      plot.width = box.x + box.width - plot.x;
      plot.height = box.y + box.height - 22 - plot.y;
      const cellWidth = plot.width / data.categories.length;
      const cellHeight = plot.height / data.series.length;
      const cells: string[] = [];
      const labels: string[] = [];
      const hoverMarks: HoverMark[] = [];
      const xLabels = data.categories.map((category) => context.formatX(category.value, data.xKind));
      data.series.forEach((series, row) => {
        series.values.forEach((value, column) => {
          if (value == null) return;
          const fill = steps[classOf(value)]!;
          const x = plot.x + column * cellWidth;
          const y = plot.y + row * cellHeight;
          cells.push(
            el("rect", { x: x + 1, y: y + 1, width: Math.max(0.5, cellWidth - 2), height: Math.max(0.5, cellHeight - 2), rx: 2, fill }, tooltip(`${xLabels[column]}, ${series.name}: ${context.formatValue(value, data.valueKind)}`)),
          );
          hoverMarks.push({ x: x + 1, y: y + 1, width: Math.max(0.5, cellWidth - 2), height: Math.max(0.5, cellHeight - 2), heading: `${xLabels[column]}, ${series.name}`, lines: [{ text: context.formatValue(value, data.valueKind), color: fill }] });
          if (spec.labels === true) {
            const text = context.formatValue(value, data.valueKind, { compact: true });
            if (textWidth(text, AXIS_SIZE) + 6 <= cellWidth && cellHeight >= AXIS_SIZE + 4) {
              labels.push(textEl(text, { x: x + cellWidth / 2, y: y + cellHeight / 2 + 4, "text-anchor": "middle", "font-size": AXIS_SIZE, fill: inkOn(fill) }));
            }
          }
        });
      });
      addHoverMarks(context, hoverMarks);
      const rowText = rowLabels.map((label, row) =>
        cellHeight >= AXIS_SIZE || row % Math.ceil(AXIS_SIZE / cellHeight) === 0
          ? textEl(fitText(label, labelRoom, AXIS_SIZE), { x: plot.x - 8, y: plot.y + (row + 0.5) * cellHeight + 4, "text-anchor": "end", "font-size": AXIS_SIZE, fill: theme.textSecondary })
          : "",
      );
      const centers = data.categories.map((_, column) => plot.x + (column + 0.5) * cellWidth);
      return [
        el("g", {}, ...cells),
        labels.length > 0 ? el("g", { "aria-hidden": "true" }, ...labels) : "",
        el("g", { "aria-hidden": "true" }, ...rowText),
        bandLabels(xLabels, centers, cellWidth, plot.y + plot.height + 16, context),
      ].join("");
    },
  };
}
