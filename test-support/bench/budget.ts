// Shared by the benchmarks in this folder: a measured number against a budget, a table for the GitHub job summary,
// and a non-zero exit when any budget is exceeded. Every budget can be overridden with an environment variable, so a
// slow machine can raise one without editing code. Budgets are set at several times the median measured on a CI
// runner, so noise on a shared runner doesn't fail a build and only a real regression (a scan that became quadratic,
// a dependency that doubled the bundle) does.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";

export interface Measurement {
  readonly name: string;
  readonly value: number;
  /** "ms" or "KiB". */
  readonly unit: string;
  /** The budget's default; `envName` overrides it. */
  readonly budget: number;
  readonly envName: string;
  readonly note?: string;
}

export const round = (n: number): number => Math.round(n * 100) / 100;

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/** Nearest-rank percentile of a sorted list. */
export function percentile(sorted: readonly number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

function budgetOf(measurement: Measurement): number {
  const configured = Number(process.env[measurement.envName]);
  return Number.isFinite(configured) && configured > 0 ? configured : measurement.budget;
}

/** Prints the table, writes bench-results/<file>.{json,md}, appends it to the job summary, and returns the names over budget. */
export function report(file: string, title: string, intro: string, measurements: readonly Measurement[]): string[] {
  const rows = measurements.map((m) => ({ ...m, value: round(m.value), budget: budgetOf(m) }));
  const over = rows.filter((m) => m.value >= m.budget).map((m) => m.name);
  const lines = [
    `## ${title}`,
    "",
    intro,
    "",
    "| Measure | Measured | Budget | |",
    "| --- | ---: | ---: | --- |",
    ...rows.map((m) => `| ${m.name}${m.note ? ` (${m.note})` : ""} | ${m.value} ${m.unit} | ${m.budget} ${m.unit} | ${m.value >= m.budget ? "OVER BUDGET" : "ok"} |`),
    "",
  ];
  const markdown = lines.join("\n");
  mkdirSync("bench-results", { recursive: true });
  writeFileSync(`bench-results/${file}.json`, JSON.stringify(rows, null, 2));
  writeFileSync(`bench-results/${file}.md`, markdown);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + "\n");
  console.log(markdown);
  return over;
}
