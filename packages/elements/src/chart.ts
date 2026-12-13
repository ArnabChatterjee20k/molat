import { ChartError, MAX_INLINE_CSV_LENGTH, readCsv, renderChart, type ThemeName } from "@molat/charts";
import type { Attrs } from "@molat/engine";
import { define, setMarkup } from "./editor-element.ts";

const STYLE = `
:host { display: block; color-scheme: light dark; }
:host([hidden]) { display: none; }
/* In the editor: a gutter around the chart that isn't a control, so a click there selects the block. Layout doesn't move. */
:host([data-block-id]) { padding: 6px; margin: -6px; border-radius: 10px; cursor: default; }
:host(.molat-selected) { outline: 2px solid var(--molat-chart-focus, Highlight); outline-offset: -2px; }
.chart svg { display: block; width: 100%; height: auto; }
.message { margin: 0; padding: 12px 14px; border: 1px solid var(--molat-chart-border, rgb(128 128 128 / 0.35)); border-radius: 8px; font-size: 14px; }
details { margin-top: 8px; font-size: 14px; }
summary { cursor: pointer; width: fit-content; padding: 4px 0; }
summary:focus-visible { outline: 2px solid var(--molat-chart-focus, Highlight); outline-offset: 2px; }
.data { overflow-x: auto; }
table { border-collapse: collapse; font-variant-numeric: tabular-nums; }
caption { text-align: start; padding-bottom: 4px; font-weight: 600; }
th, td { padding: 4px 10px; border-bottom: 1px solid var(--molat-chart-border, rgb(128 128 128 / 0.35)); text-align: start; }
td.number { text-align: end; }
`;

// On the server there is no HTMLElement; the class still loads and nothing registers.
const ElementBase = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

let chartCount = 0;

/**
 * Draws a chart block: `attrs` is `{ spec, csv }` (see `chartBlock` in @molat/charts). The SVG
 * comes from renderChart, which escapes every name and cell; the chart's values are also in a
 * "Show data" table. Data or a spec that can't be drawn shows a plain message instead. Set the
 * `theme` attribute to "light" or "dark" to override the page's colour scheme.
 */
export class MolatChart extends ElementBase {
  static observedAttributes = ["theme"];
  readonly #chart: HTMLElement;
  readonly #data: HTMLElement;
  readonly #id = `molat-chart-${chartCount++}`;
  #attrs: Attrs = {};
  #drawn = "";
  #scheme: MediaQueryList | null = null;
  readonly #schemeChanged = () => this.#draw();

  constructor() {
    super();
    const root = this.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = STYLE;
    this.#chart = document.createElement("div");
    this.#chart.className = "chart";
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Show data";
    this.#data = document.createElement("div");
    this.#data.className = "data";
    details.append(summary, this.#data);
    root.append(style, this.#chart, details);
  }

  /** The block's attrs, `{ spec, csv }`. The view sets them; a page can too. */
  get attrs(): Attrs {
    return this.#attrs;
  }

  set attrs(attrs: Attrs) {
    this.#attrs = attrs;
    this.#draw();
  }

  connectedCallback(): void {
    this.#scheme = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
    this.#scheme?.addEventListener?.("change", this.#schemeChanged);
    this.#draw();
  }

  disconnectedCallback(): void {
    this.#scheme?.removeEventListener?.("change", this.#schemeChanged);
    this.#scheme = null;
  }

  attributeChangedCallback(): void {
    this.#draw();
  }

  #theme(): ThemeName {
    const asked = this.getAttribute("theme");
    if (asked === "light" || asked === "dark") return asked;
    return this.#scheme?.matches ? "dark" : "light";
  }

  #draw(): void {
    const { spec, csv } = this.#attrs;
    const theme = this.#theme();
    // Drawing again for the same data is skipped, so an update that changed nothing keeps the disclosure and focus.
    const key = `${theme}\n${JSON.stringify(spec ?? null)}\n${typeof csv === "string" ? csv : ""}`;
    if (key === this.#drawn) return;
    this.#drawn = key;
    try {
      if (typeof csv !== "string") throw new ChartError("empty_table", "This chart has no data.");
      if (csv.length > MAX_INLINE_CSV_LENGTH) throw new ChartError("input_too_large", `The data is larger than the ${MAX_INLINE_CSV_LENGTH} characters a chart keeps inline.`);
      const table = readCsv(csv, { limits: { maxLength: MAX_INLINE_CSV_LENGTH } });
      const rendered = renderChart(table, spec, { theme, id: this.#id });
      setMarkup(this.#chart, rendered.svg);
      setMarkup(this.#data, rendered.table);
      this.#data.parentElement!.hidden = false;
    } catch (error) {
      if (!(error instanceof ChartError)) throw error;
      const message = document.createElement("p");
      message.className = "message";
      message.setAttribute("role", "alert");
      message.textContent = `This chart can't be drawn: ${error.message}`;
      this.#chart.replaceChildren(message);
      this.#data.replaceChildren();
      this.#data.parentElement!.hidden = true;
    }
  }
}

define("molat-chart", MolatChart);

declare global {
  interface HTMLElementTagNameMap {
    "molat-chart": MolatChart;
  }
}
