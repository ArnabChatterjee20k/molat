// Scatter and bubble charts. Up to three series keep their own colour (the most that stay apart
// when every pair can sit side by side); the rest fold into "Other". Dense plots keep one point
// per small grid cell, which draws the same picture with far fewer marks.

import { onePointPerCell } from "../downsample.ts";
import { ChartError } from "../error.ts";
import type { ValueKind } from "../format.ts";
import { kindOf, type PlotPoint, pointRows } from "../prepare.ts";
import type { ChartSpec } from "../spec.ts";
import { el, isolate } from "../svg.ts";
import type { Table } from "../table.ts";
import { axisTitles, dot, horizontalGrid, scaleFor, valueTicks, verticalGrid } from "./axes.ts";
import { addHoverMark, type Box, type ChartContext, type ChartPlan, emptyPlot, type HoverMark, type LegendItem, MAX_HOVER_ITEMS, MAX_TABLE_ROWS } from "./frame.ts";

const MAX_NAMED_SERIES = 3;
const DENSE = 2_000;

export function pointPlan(table: Table, spec: ChartSpec, context: ChartContext, isBubble: boolean): ChartPlan {
  if (isBubble && spec.size === undefined) throw new ChartError("invalid_spec", "A bubble chart needs a size column.");
  const data = pointRows(table, isBubble ? spec : { ...spec, size: undefined }, MAX_NAMED_SERIES);
  const xKind = kindOf(data.x);
  const yKind = kindOf(data.y);
  const sizeKind: ValueKind | undefined = data.size ? kindOf(data.size) : undefined;
  const count = data.series.length;
  const total = data.series.reduce((sum, series) => sum + series.points.length, 0);
  const legend: LegendItem[] = count > 1 ? data.series.map((series) => ({ name: series.name, color: context.colorOf(series, count), shape: "dot" })) : [];
  const describe = (point: PlotPoint, seriesName: string) => {
    const parts = [`${data.x.name} ${context.formatX(point.x, xKind)}`, `${data.y.name} ${context.formatValue(point.y, yKind)}`];
    if (point.size !== undefined && sizeKind) parts.push(`${data.size!.name} ${context.formatValue(point.size, sizeKind)}`);
    return `${count > 1 ? `${seriesName}: ` : ""}${parts.join(", ")}`;
  };
  const rows: string[][] = [];
  for (const series of data.series) {
    for (const point of series.points) {
      if (rows.length >= MAX_TABLE_ROWS) break;
      const row = [context.formatX(point.x, xKind), context.formatValue(point.y, yKind)];
      if (point.size !== undefined && sizeKind) row.push(context.formatValue(point.size, sizeKind));
      if (count > 1) row.push(series.name);
      rows.push(row);
    }
  }
  const columns = [data.x.name, data.y.name, ...(data.size ? [data.size.name] : []), ...(count > 1 ? [spec.series ?? "Series"] : [])];
  const name = isBubble ? "Bubble chart" : "Scatter plot";
  return {
    legend,
    legendDefault: "top",
    summary: `${name} of ${isolate(data.y.name)} against ${isolate(data.x.name)}${data.size ? `, sized by ${isolate(data.size.name)}` : ""}: ${total} ${total === 1 ? "point" : "points"}${count > 1 ? ` in ${count} series` : ""}.`,
    table: { columns, numeric: columns.map((_, i) => i < (data.size ? 3 : 2)), rows, totalRows: total },
    notes: total > DENSE ? [`${total} points; where points overlap, one is drawn.`] : [],
    draw(box) {
      if (total === 0) return emptyPlot(box, context.theme);
      const xTitle = spec.axes?.x?.title ?? data.x.name;
      const yTitle = spec.axes?.y?.title ?? data.y.name;
      let xLow = Infinity;
      let xHigh = -Infinity;
      let yLow = Infinity;
      let yHigh = -Infinity;
      let sizeHigh = 0;
      for (const series of data.series) for (const point of series.points) {
        xLow = Math.min(xLow, point.x);
        xHigh = Math.max(xHigh, point.x);
        yLow = Math.min(yLow, point.y);
        yHigh = Math.max(yHigh, point.y);
        sizeHigh = Math.max(sizeHigh, point.size ?? 0);
      }
      const maxRadius = isBubble ? 24 : 4;
      const yTicks = valueTicks(yLow, yHigh, box.height - 60, yKind, context, { log: spec.axes?.y?.scale === "log", zero: spec.axes?.y?.zero === true });
      const plot: Box = { x: box.x + yTicks.labelWidth + 8 + 18, y: box.y + maxRadius, width: 0, height: 0 };
      plot.width = box.x + box.width - plot.x - maxRadius;
      plot.height = box.y + box.height - 22 - 18 - plot.y;
      const xTicks = valueTicks(xLow, xHigh, plot.width, xKind, context, { spacing: 90, log: spec.axes?.x?.scale === "log", zero: spec.axes?.x?.zero === true });
      const xScale = scaleFor(xTicks, plot.x, plot.x + plot.width);
      const yScale = scaleFor(yTicks, plot.y + plot.height, plot.y);
      const parts = [horizontalGrid(yTicks, yScale, plot, context), verticalGrid(xTicks, xScale, plot, context)];
      const radius = (size: number | undefined) => (isBubble ? 4 + Math.sqrt((size ?? 0) / (sizeHigh || 1)) * (maxRadius - 4) : 4);

      const marks: string[] = [];
      const hoverMarks: HoverMark[] = [];
      // Dense plots share one grid across series: one point per cell, whichever series it is in.
      const cell = isBubble ? 12 : 6;
      const columnsInGrid = Math.ceil(plot.width / cell) + 2;
      const taken = new Set<number>();
      const cellOf = (point: PlotPoint) => {
        const gx = Math.floor((xScale.map(point.x) - plot.x) / cell) + 1;
        const gy = Math.floor((yScale.map(point.y) - plot.y) / cell) + 1;
        return gy * columnsInGrid + gx;
      };
      data.series.forEach((series) => {
        const color = context.colorOf(series, count);
        // Largest bubbles first, so smaller ones draw on top and stay visible.
        let points = isBubble ? series.points.slice().sort((a, b) => (b.size ?? 0) - (a.size ?? 0)) : series.points;
        if (total > DENSE) {
          points = onePointPerCell(points, cellOf).filter((point) => {
            const at = cellOf(point);
            if (taken.has(at)) return false;
            taken.add(at);
            return true;
          });
        }
        for (const point of points) {
          const px = xScale.map(point.x);
          const py = yScale.map(point.y);
          const r = radius(point.size);
          marks.push(dot(px, py, r, color, context, describe(point, series.name)));
          if (hoverMarks.length < MAX_HOVER_ITEMS) {
            const lines = [{ text: `${data.x.name}: ${context.formatX(point.x, xKind)}`, color }, { text: `${data.y.name}: ${context.formatValue(point.y, yKind)}`, color }];
            if (point.size !== undefined && sizeKind) lines.push({ text: `${data.size!.name}: ${context.formatValue(point.size, sizeKind)}`, color });
            hoverMarks.push({ x: px - r, y: py - r, width: r * 2, height: r * 2, ...(count > 1 ? { heading: series.name } : {}), lines });
          }
        }
      });
      // Left to right, top to bottom.
      hoverMarks.sort((a, b) => a.x + a.width / 2 - (b.x + b.width / 2) || a.y - b.y);
      for (const mark of hoverMarks) addHoverMark(context, mark);
      parts.push(el("g", {}, ...marks));
      parts.push(axisTitles(plot, box, context, xTitle, yTitle));
      return parts.join("");
    },
  };
}
