// CSV fixtures for every chart type, generated from fixed formulas so they never change.

import { CHART_SPEC_VERSION, type ChartSpec } from "../src/index.ts";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** 24 months of revenue and costs, in dollars, with a month name column. */
export const monthlyCsv = [
  "Month,Revenue,Costs,Margin",
  ...Array.from({ length: 24 }, (_, i) => {
    const month = `${2023 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
    const revenue = 42_000 + i * 1_250 + ((i * 7) % 5) * 900;
    const costs = 30_000 + i * 600 + ((i * 3) % 4) * 700;
    return `${month},"$${revenue.toLocaleString("en-US")}","$${costs.toLocaleString("en-US")}",${(((revenue - costs) / revenue) * 100).toFixed(1)}%`;
  }),
].join("\n");

/** Sales per region and product, long format, semicolon-separated with decimal commas. */
export const regionsCsv = [
  "Region;Product;Sales;Units",
  ...["North", "South", "East", "West", "Central"].flatMap((region, r) =>
    ["Laptops", "Phones", "Tablets"].map((product, p) => `${region};${product};${(1200 + r * 340 + p * 515 + ((r * p) % 3) * 120).toString().replace(/\B(?=(\d{3})+$)/, ".")},50;${20 + r * 3 + p * 7}`),
  ),
].join("\n");

/** Countries with three measures and a continent, for scatter and bubble charts. */
export const countriesCsv = [
  "Country\tGDP per capita\tLife expectancy\tPopulation (m)\tContinent",
  ...Array.from({ length: 40 }, (_, i) => {
    const gdp = 800 + ((i * 2_371) % 60_000);
    const life = 52 + Math.log10(gdp) * 6 + ((i * 13) % 7) - 3;
    const population = 1 + ((i * 37) % 300);
    return `Country ${i + 1}\t${gdp}\t${life.toFixed(1)}\t${population}\t${["Africa", "Americas", "Asia", "Europe"][i % 4]}`;
  }),
].join("\r\n");

/** Response times in milliseconds, for a histogram. */
export const latencyCsv = ["Latency (ms)", ...Array.from({ length: 300 }, (_, i) => String(Math.round(80 + 40 * Math.sin(i) + ((i * 17) % 90))))].join("\n");

/** Hours by weekday and team, for a heatmap. */
export const hoursCsv = [
  "Day,Team,Hours",
  ...["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].flatMap((day, d) =>
    ["Design", "Platform", "Editor", "Sync", "Support"].map((team, t) => `${day},${team},${d >= 5 ? (t * 3) % 7 : 20 + ((d * 5 + t * 11) % 25)}`),
  ),
].join("\n");

export const v = CHART_SPEC_VERSION;

/** One spec per chart type, with the fixture it draws. */
export const gallery: { name: string; csv: string; spec: ChartSpec }[] = [
  { name: "column", csv: regionsCsv, spec: { version: v, type: "column", title: "Sales by region", x: "Region", y: ["Sales"], labels: true } },
  { name: "column-grouped", csv: regionsCsv, spec: { version: v, type: "column", title: "Sales by region and product", x: "Region", y: ["Sales"], series: "Product" } },
  { name: "column-stacked", csv: regionsCsv, spec: { version: v, type: "column", title: "Sales by region, stacked", x: "Region", y: ["Sales"], series: "Product", stack: "stacked", labels: true } },
  { name: "column-percent", csv: regionsCsv, spec: { version: v, type: "column", title: "Product mix by region", x: "Region", y: ["Sales"], series: "Product", stack: "percent" } },
  { name: "bar", csv: regionsCsv, spec: { version: v, type: "bar", title: "Units by region", x: "Region", y: ["Units"], sort: { by: "y", order: "desc" }, labels: true } },
  { name: "bar-stacked", csv: regionsCsv, spec: { version: v, type: "bar", title: "Units by region and product", x: "Region", y: ["Units"], series: "Product", stack: "stacked" } },
  { name: "line", csv: monthlyCsv, spec: { version: v, type: "line", title: "Revenue and costs", x: "Month", y: ["Revenue", "Costs"], caption: "Monthly, in US dollars." } },
  { name: "area", csv: monthlyCsv, spec: { version: v, type: "area", title: "Revenue", x: "Month", y: ["Revenue"] } },
  { name: "area-stacked", csv: monthlyCsv, spec: { version: v, type: "area", title: "Revenue and costs, stacked", x: "Month", y: ["Costs", "Revenue"], stack: "stacked" } },
  { name: "scatter", csv: countriesCsv, spec: { version: v, type: "scatter", title: "Life expectancy and income", x: "GDP per capita", y: ["Life expectancy"], series: "Continent", axes: { x: { scale: "log" } } } },
  { name: "bubble", csv: countriesCsv, spec: { version: v, type: "bubble", title: "Life expectancy, income and population", x: "GDP per capita", y: ["Life expectancy"], size: "Population (m)" } },
  { name: "pie", csv: regionsCsv, spec: { version: v, type: "pie", title: "Sales share by region", x: "Region", y: ["Sales"] } },
  { name: "donut", csv: regionsCsv, spec: { version: v, type: "donut", title: "Sales share by product", x: "Product", y: ["Sales"] } },
  { name: "histogram", csv: latencyCsv, spec: { version: v, type: "histogram", title: "Response times", x: "Latency (ms)" } },
  { name: "combo", csv: monthlyCsv, spec: { version: v, type: "combo", title: "Revenue and margin", x: "Month", y: ["Revenue", "Margin"], lines: ["Margin"], filter: [{ column: "Month", op: "gte", value: "2024-01-01" }] } },
  { name: "kpi", csv: monthlyCsv, spec: { version: v, type: "kpi", title: "Monthly revenue", x: "Month", y: ["Revenue"] } },
  { name: "sparkline", csv: monthlyCsv, spec: { version: v, type: "sparkline", title: "Revenue trend", x: "Month", y: ["Revenue"], labels: true } },
  { name: "heatmap", csv: hoursCsv, spec: { version: v, type: "heatmap", title: "Hours by day and team", x: "Day", series: "Team", y: ["Hours"], labels: true } },
  { name: "table", csv: regionsCsv, spec: { version: v, type: "table", title: "Sales", sort: { by: "y", order: "desc" }, x: "Region", y: ["Product", "Sales"] } },
];
