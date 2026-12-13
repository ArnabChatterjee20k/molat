// The table view: the filtered, sorted rows drawn as a grid of text in the SVG. Every chart also
// returns its values as an HTML table; this chart type makes the table the picture.

import { kindOf, requireColumn, selectRows, columnsByName } from "../prepare.ts";
import type { ChartSpec } from "../spec.ts";
import { el, fitText, isolate, textEl } from "../svg.ts";
import type { Column, Table } from "../table.ts";
import { type ChartContext, type ChartPlan, emptyPlot, MAX_TABLE_ROWS, TABULAR } from "./frame.ts";

const ROW_HEIGHT = 24;
const SIZE = 12;

export function tableViewPlan(table: Table, spec: ChartSpec, context: ChartContext): ChartPlan {
  const columns = columnsByName(table);
  const names = spec.x !== undefined || spec.y !== undefined ? [...(spec.x === undefined ? [] : [spec.x]), ...(spec.y ?? [])] : table.columns.map((column) => column.name);
  const shown: Column[] = names.slice(0, 32).map((name) => requireColumn(columns, name, "table"));
  const rows = selectRows(table, columns, spec.filter);
  if (spec.sort) {
    const key = requireColumn(columns, spec.sort.by === "x" ? spec.x : spec.y?.[0], "sort");
    const direction = spec.sort.order === "desc" ? -1 : 1;
    rows.sort((a, b) => {
      const left = key.values[a];
      const right = key.values[b];
      if (left == null || right == null) return left == null ? (right == null ? a - b : 1) : -1;
      return (left < right ? -1 : left > right ? 1 : 0) * direction || a - b;
    });
  }
  const text = (column: Column, row: number) => {
    const value = column.values[row];
    if (value == null) return "";
    return typeof value === "string" ? value : column.type === "date" ? context.formatX(value, kindOf(column)) : context.formatValue(value, kindOf(column));
  };
  const numeric = shown.map((column) => column.type !== "category" && column.type !== "date");
  return {
    legend: [],
    legendDefault: "none",
    summary: `Table of ${rows.length} ${rows.length === 1 ? "row" : "rows"} and ${shown.length} ${shown.length === 1 ? "column" : "columns"}: ${shown.map((column) => isolate(column.name)).slice(0, 8).join(", ")}.`,
    table: { columns: shown.map((column) => column.name), numeric, rows: rows.slice(0, MAX_TABLE_ROWS).map((row) => shown.map((column) => text(column, row))), totalRows: rows.length },
    notes: [],
    draw(box) {
      const { theme } = context;
      if (shown.length === 0) return emptyPlot(box, theme);
      const fit = Math.max(0, Math.floor(box.height / ROW_HEIGHT) - 1);
      const visible = rows.length > fit ? rows.slice(0, Math.max(0, fit - 1)) : rows;
      const width = box.width / shown.length;
      const parts: string[] = [];
      const cellX = (i: number) => (numeric[i] ? box.x + width * (i + 1) - 8 : box.x + width * i + 8);
      const anchor = (i: number) => (numeric[i] ? "end" : "start");
      shown.forEach((column, i) => {
        parts.push(textEl(fitText(column.name, width - 16, SIZE), { x: cellX(i), y: box.y + 16, "text-anchor": anchor(i), "font-size": SIZE, "font-weight": 600, fill: theme.textPrimary }));
      });
      parts.push(el("line", { x1: box.x, x2: box.x + box.width, y1: box.y + ROW_HEIGHT, y2: box.y + ROW_HEIGHT, stroke: theme.axis, "stroke-width": 1, "shape-rendering": "crispEdges" }));
      visible.forEach((row, r) => {
        const y = box.y + ROW_HEIGHT * (r + 1);
        shown.forEach((column, i) => {
          parts.push(textEl(fitText(text(column, row), width - 16, SIZE), { x: cellX(i), y: y + 16, "text-anchor": anchor(i), "font-size": SIZE, fill: theme.textPrimary, style: numeric[i] ? TABULAR : undefined }));
        });
        parts.push(el("line", { x1: box.x, x2: box.x + box.width, y1: y + ROW_HEIGHT, y2: y + ROW_HEIGHT, stroke: theme.grid, "stroke-width": 1, "shape-rendering": "crispEdges" }));
      });
      if (visible.length < rows.length) {
        const y = box.y + ROW_HEIGHT * (visible.length + 1);
        parts.push(textEl(`and ${rows.length - visible.length} more rows`, { x: box.x + 8, y: y + 16, "font-size": SIZE, fill: theme.textSecondary }));
      }
      return parts.join("");
    },
  };
}
