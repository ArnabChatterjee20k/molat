import { type ChartHover, type ChartType, chartSizeIn, ChartError, fetchChartData, parseChartDataFile, type ChartDataFile, type ChartSourceState, MAX_INLINE_CSV_LENGTH, readCsv, renderChart, type HoverColumn, type HoverMark, type Table, type ThemeName } from "@molat/charts";
import type { Attrs } from "@molat/engine";
import { define, setMarkup } from "./editor-element.ts";

const STYLE = `
:host { display: block; }
:host([hidden]) { display: none; }
/* In the editor: a gutter around the chart that isn't a control, so a click there selects the block. Layout doesn't move. */
:host([data-block-id]) { padding: 6px; margin: -6px; border-radius: 10px; cursor: default; }
:host(.molat-selected) { outline: 2px solid var(--molat-chart-focus, Highlight); outline-offset: -2px; }
/* The outline already says the block is selected; the browser would also paint the text in it as selected. */
:host(.molat-selected) ::selection { background-color: transparent; }
.stage { position: relative; }
.stage[tabindex]:focus { outline: none; }
.stage[tabindex]:focus-visible { outline: 2px solid var(--molat-chart-focus, Highlight); outline-offset: 2px; border-radius: 4px; }
.chart svg { display: block; width: 100%; height: auto; }
/* The tooltip layer answers pointers by position, so the marks' own <title> tooltips stay quiet (they remain for assistive tools). */
.chart svg * { pointer-events: none; }
.overlay { position: absolute; inset: 0; pointer-events: none; }
.overlay > [hidden] { display: none; }
.crosshair { position: absolute; width: 0; border-left: 1px dashed var(--molat-chart-crosshair, GrayText); }
.dot { position: absolute; width: 8px; height: 8px; margin: -4px 0 0 -4px; border-radius: 50%; border: 2px solid Canvas; box-sizing: content-box; background: GrayText; }
.ring { position: absolute; box-sizing: border-box; min-width: 10px; min-height: 10px; border: 2px solid var(--molat-chart-focus, Highlight); border-radius: 3px; transform: translate(-1px, -1px); }
.tooltip { position: absolute; z-index: 1; box-sizing: border-box; width: max-content; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--molat-chart-border, rgb(128 128 128 / 0.35)); background: Canvas; color: CanvasText; box-shadow: 0 2px 8px rgb(0 0 0 / 0.18); font: 12px/1.35 system-ui, -apple-system, 'Segoe UI', sans-serif; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.tip-heading { font-weight: 600; margin-bottom: 2px; }
.tip-line { display: flex; gap: 6px; align-items: baseline; }
.swatch { flex: none; width: 8px; height: 8px; border-radius: 2px; background: GrayText; }
.edit { position: absolute; top: 6px; right: 6px; z-index: 2; display: none; padding: 3px 8px; border: 1px solid var(--molat-chart-border, rgb(128 128 128 / 0.35)); border-radius: 6px; background: Canvas; color: CanvasText; font: 12px/1.3 system-ui, -apple-system, 'Segoe UI', sans-serif; cursor: pointer; }
:host([data-editable]) .edit { display: var(--molat-chart-edit-display, block); opacity: 0; pointer-events: none; }
:host([data-editable].molat-selected) .edit, :host([data-editable]:focus-within) .edit, .edit:focus-visible { opacity: 1; pointer-events: auto; }
@media (hover: hover) and (pointer: fine) { :host([data-editable]:hover) .edit { opacity: 1; pointer-events: auto; } }
.edit:focus-visible { outline: 2px solid var(--molat-chart-focus, Highlight); outline-offset: 1px; }
:host([theme="dark"]) { color-scheme: dark; }
:host([theme="light"]) { color-scheme: light; }
.source-note { margin: 0 0 6px; padding: 6px 10px; border: 1px solid var(--molat-chart-border, rgb(128 128 128 / 0.35)); border-radius: 6px; font-size: 13px; }
.source-note[hidden] { display: none; }
.message { margin: 0; padding: 12px 14px; border: 1px solid var(--molat-chart-border, rgb(128 128 128 / 0.35)); border-radius: 8px; font-size: 14px; }
/* Slides leave "Show data" out. */
details:not([hidden]) { display: var(--molat-chart-data-display, block); }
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

/** Sent (bubbling, composed) when the person asks to edit the chart: the Edit chart button, or Enter on the focused chart. */
export const CHART_EDIT_EVENT = "molat-chart-edit";

/** Loads the panel that edits charts, on a page that doesn't load it at once (see `loadPanelWithFirstChart`). */
let loadPanel: (() => Promise<unknown>) | null = null;
let panelLoading: Promise<unknown> | null = null;

/** Has `load` bring in the panel that edits charts with the first chart shown in an editor. When it fails, the next chart or press of Edit chart tries again. */
export function loadPanelWithFirstChart(load: () => Promise<unknown>): void {
  loadPanel = load;
}

/** Starts loading the panel where that is still to do. Null when it is there. */
function panelOnItsWay(): Promise<unknown> | null {
  if (!loadPanel) return null;
  return (panelLoading ??= loadPanel().then(
    () => (loadPanel = null),
    () => {
      panelLoading = null;
      console.error("The panel that edits charts could not be loaded. The next press of Edit chart tries again.");
    },
  ));
}

/** A colour from the chart's own palette or spec: #rrggbb, or a light-dark() pair of them. Anything else is not used for styling. */
const isChartColor = (value: string | undefined): value is string => value !== undefined && /^(?:#[0-9a-f]{6}|light-dark\(#[0-9a-f]{6}, #[0-9a-f]{6}\))$/i.test(value);

/** Whether a point (in the chart's own units) is over a mark: inside its sector, or inside its box with a little room. */
function isOverMark(mark: HoverMark, x: number, y: number): boolean {
  const { sector } = mark;
  if (sector) {
    const dx = x - sector.cx;
    const dy = y - sector.cy;
    const distance = Math.hypot(dx, dy);
    if (distance > sector.outer || distance < sector.inner) return false;
    const angle = (Math.atan2(dx, -dy) + Math.PI * 2) % (Math.PI * 2);
    return sector.to - sector.from >= Math.PI * 2 - 1e-6 || (angle >= sector.from && angle <= sector.to);
  }
  const room = 3;
  return x >= mark.x - room && x <= mark.x + mark.width + room && y >= mark.y - room && y <= mark.y + mark.height + room;
}

type ChartElementFile = { url: string; status: "loading" | "ok" | "error"; table?: Table; message?: string; abort?: AbortController } | null;

/** The attached data file, or null when the attr is missing or is not a usable file. */
function dataFileOf(value: unknown): ChartDataFile | null {
  if (value === undefined || value === null) return null;
  try {
    return parseChartDataFile(value);
  } catch (error) {
    if (error instanceof ChartError) return null;
    throw error;
  }
}

/** Thrown inside the draw to show that the data file has not arrived yet. */
class LoadingData extends Error {}

/**
 * Draws a chart block: `attrs` is `{ spec, csv }` (see `chartBlock` in @molat/charts). The SVG
 * comes from renderChart, which escapes every name and cell; the chart's values are also in a
 * "Show data" table. Data or a spec that can't be drawn shows a plain message instead. Set the
 * `theme` attribute to "light" or "dark" to override the page's colour scheme.
 *
 * Over the chart, a tooltip layer answers the pointer: a crosshair and the values at that x on line
 * and area charts, the mark under the pointer on the rest. The chart is one tab stop: arrow keys move
 * between the marks (or the x positions), Home and End jump, Escape hides the tooltip. The tooltip's
 * text comes from the prepared table when the chart is drawn and is set as text; moving never draws again.
 * In an editor the block has an "Edit chart" button, and Enter on the focused chart does the same:
 * both send `molat-chart-edit` for the editor's chart panel.
 */
export class MolatChart extends ElementBase {
  static observedAttributes = ["theme", "data-block-id"];
  readonly #stage: HTMLElement;
  readonly #chart: HTMLElement;
  readonly #sourceNote: HTMLElement;
  readonly #crosshair: HTMLElement;
  readonly #dots: HTMLElement;
  readonly #ring: HTMLElement;
  readonly #tooltip: HTMLElement;
  readonly #data: HTMLElement;
  readonly #id = `molat-chart-${chartCount++}`;
  #attrs: Attrs = {};
  #drawn = "";
  /** What reading the chart's source table gave, set by the editor that shows the chart; null for a chart with no source. */
  #sourceState: ChartSourceState | null = null;
  #sourceVersion = 0;
  /** The last table the source drew, for when it can't be read any more. */
  #lastSourceTable: Table | null = null;
  /** What fetching the chart's attached data file gave, for the file the chart has now. */
  #file: ChartElementFile = null;
  /** The block's CSV as last read. */
  #inline: { readonly csv: string; readonly table: Table } | null = null;
  #frame: { readonly width: number; readonly height: number } | null = null;
  #hover: ChartHover | null = null;
  #size = { width: 1, height: 1 };
  /** The column or mark the keyboard is on, or -1. */
  #active = -1;

  constructor() {
    super();
    const root = this.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = STYLE;
    this.#stage = document.createElement("div");
    this.#stage.className = "stage";
    this.#chart = document.createElement("div");
    this.#chart.className = "chart";
    const overlay = document.createElement("div");
    overlay.className = "overlay";
    this.#crosshair = document.createElement("div");
    this.#crosshair.className = "crosshair";
    this.#dots = document.createElement("div");
    this.#ring = document.createElement("div");
    this.#ring.className = "ring";
    this.#tooltip = document.createElement("div");
    this.#tooltip.className = "tooltip";
    this.#tooltip.hidden = true;
    this.#crosshair.hidden = true;
    this.#ring.hidden = true;
    overlay.append(this.#crosshair, this.#dots, this.#ring, this.#tooltip);
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "edit";
    edit.textContent = "Edit chart";
    edit.addEventListener("click", () => this.#askToEdit());
    this.#sourceNote = document.createElement("p");
    this.#sourceNote.className = "source-note";
    this.#sourceNote.hidden = true;
    this.#stage.append(this.#sourceNote, this.#chart, overlay, edit);
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Show data";
    this.#data = document.createElement("div");
    this.#data.className = "data";
    // A press in the table is the person selecting its text, not a press on the block.
    this.#data.setAttribute("data-molat-own-press", "");
    details.append(summary, this.#data);
    root.append(style, this.#stage, details);
    this.#stage.addEventListener("pointermove", (event) => this.#onPointer(event));
    this.#stage.addEventListener("pointerdown", (event) => this.#onPointer(event));
    this.#stage.addEventListener("pointerleave", () => this.#onPointerLeave());
    this.#stage.addEventListener("keydown", (event) => this.#onKey(event));
    this.#stage.addEventListener("focus", () => this.#onFocus());
    this.#stage.addEventListener("blur", () => this.#hideTooltip());
  }

  /** The block's attrs, `{ spec, csv }`. The view sets them; a page can too. */
  get attrs(): Attrs {
    return this.#attrs;
  }

  set attrs(attrs: Attrs) {
    this.#attrs = attrs;
    this.#draw();
  }

  /**
   * The space the chart has on a slide, in CSS pixels: it is drawn to fill it, on the slide's own
   * background. Null (the default) draws the chart at its own shape, as wide as its container.
   */
  get frame(): { readonly width: number; readonly height: number } | null {
    return this.#frame;
  }

  set frame(frame: { readonly width: number; readonly height: number } | null) {
    this.#frame = frame;
    this.#draw();
  }

  /**
   * What reading the chart's source table gave (see `readChartSource`). While it is "ok" the chart
   * draws that table; otherwise it keeps the last data it drew, with a note saying why. The editor
   * sets this when the block has a `source` attr and sets null when it has none.
   */
  get sourceState(): ChartSourceState | null {
    return this.#sourceState;
  }

  set sourceState(state: ChartSourceState | null) {
    if (state === this.#sourceState) return;
    this.#sourceState = state;
    this.#sourceVersion++;
    if (state === null) this.#lastSourceTable = null;
    this.#draw();
  }

  connectedCallback(): void {
    this.#markEditable();
    if (this.#file === null && dataFileOf(this.#attrs.file)) this.#drawn = "";
    this.#draw();
  }

  disconnectedCallback(): void {
    // A fetch still going stops; it starts again if the element is put back.
    if (this.#file?.status === "loading") {
      this.#file.abort?.abort();
      this.#file = null;
      this.#drawn = "";
    }
  }

  attributeChangedCallback(): void {
    this.#markEditable();
    this.#draw();
  }

  /** Whether the block is in an editor's text box (not a slide or a preview): only then it offers Edit chart. */
  #markEditable(): void {
    if (this.toggleAttribute("data-editable", this.hasAttribute("data-block-id") && this.#isInEditor())) void panelOnItsWay();
  }

  /** Asked of the parent: the renderer sets `contenteditable="false"` on the chart itself, on slides too. */
  #isInEditor(): boolean {
    return this.parentElement?.closest(".molat-editor-surface, [contenteditable]") != null;
  }

  #theme(): ThemeName {
    const asked = this.getAttribute("theme");
    return asked === "light" || asked === "dark" ? asked : "page";
  }

  #askToEdit(): void {
    const blockId = this.getAttribute("data-block-id");
    if (blockId === null || this.closest('[aria-readonly="true"]')) return;
    const ask = () => this.dispatchEvent(new CustomEvent(CHART_EDIT_EVENT, { bubbles: true, composed: true, detail: { blockId } }));
    // Pressed before the panel is there: it opens once it is.
    const loading = panelOnItsWay();
    if (loading) void loading.then(ask);
    else ask();
  }

  /** Starts fetching the attached data file when the chart has a new one; returns what is known about it now. */
  #fileNow(): NonNullable<ChartElementFile> | null {
    const file = dataFileOf(this.#attrs.file);
    if (!file) {
      this.#file?.abort?.abort();
      this.#file = null;
      return null;
    }
    if (this.#file?.url === file.url) return this.#file;
    this.#file?.abort?.abort();
    if (!this.isConnected) {
      this.#file = null;
      return { url: file.url, status: "loading" };
    }
    const abort = new AbortController();
    const state: NonNullable<ChartElementFile> = { url: file.url, status: "loading", abort };
    this.#file = state;
    fetchChartData(file, { signal: abort.signal }).then(
      (table) => {
        if (this.#file !== state) return;
        state.status = "ok";
        state.table = table;
        this.#drawn = "";
        this.#draw();
      },
      (error: unknown) => {
        if (this.#file !== state) return;
        state.status = "error";
        state.message = error instanceof ChartError ? error.message : "The data file could not be read.";
        this.#drawn = "";
        this.#draw();
      },
    );
    return state;
  }

  #draw(): void {
    const { spec, csv } = this.#attrs;
    const theme = this.#theme();
    const file = this.#fileNow();
    const fileKey = file ? `${file.url} ${file.status}` : "";
    // Drawing again for the same data is skipped, so an update that changed nothing keeps the disclosure and focus.
    const key = `${theme}\n${JSON.stringify(spec ?? null)}\n${typeof csv === "string" ? csv : ""}\n${this.#sourceVersion}\n${fileKey}\n${this.#frame ? `${this.#frame.width}x${this.#frame.height}` : ""}`;
    if (key === this.#drawn) return;
    this.#drawn = key;
    this.#hideTooltip();
    this.#active = -1;
    let sourceNote = "";
    const type = (spec as { type?: ChartType } | null | undefined)?.type;
    const options = { theme, id: this.#id, background: this.#frame === null, ...(this.#frame ? chartSizeIn(type, this.#frame) : {}) };
    try {
      const source = this.#sourceState;
      let rendered: ReturnType<typeof renderChart> | undefined;
      if (source?.status === "ok") {
        try {
          rendered = renderChart(source.table, spec, options);
          this.#lastSourceTable = source.table;
        } catch (error) {
          if (!(error instanceof ChartError)) throw error;
          sourceNote = `The source table does not fit this chart (${error.message}). Showing the last data.`;
        }
      } else if (source?.status === "missing") {
        sourceNote = "The source table is missing. Showing the last data.";
      } else if (source?.status === "invalid") {
        sourceNote = `The source table can't be used: ${source.message} Showing the last data.`;
      }
      if (!rendered) {
        let table = source ? this.#lastSourceTable : null;
        if (!table && file) {
          if (file.status === "loading") throw new LoadingData();
          if (file.status === "error") throw new ChartError("data_unavailable", file.message ?? "The data file could not be read.");
          table = file.table ?? null;
        }
        if (!table) {
          if (typeof csv !== "string") throw new ChartError("empty_table", "This chart has no data.");
          if (csv.length > MAX_INLINE_CSV_LENGTH) throw new ChartError("input_too_large", `The data is larger than the ${MAX_INLINE_CSV_LENGTH} characters a chart keeps inline.`);
          // Fitting a slide draws the same data at several sizes; it is read once.
          if (this.#inline?.csv !== csv) this.#inline = { csv, table: readCsv(csv, { header: true, limits: { maxLength: MAX_INLINE_CSV_LENGTH } }) };
          table = this.#inline.table;
        }
        rendered = renderChart(table, spec, options);
      }
      setMarkup(this.#chart, rendered.svg);
      setMarkup(this.#data, rendered.table);
      this.#data.parentElement!.hidden = false;
      this.#hover = rendered.hover.columns.length > 0 || rendered.hover.marks.length > 0 ? rendered.hover : null;
      this.#size = { width: rendered.width, height: rendered.height };
      this.#stage.style.maxWidth = this.#frame ? `${(this.#frame.height * rendered.width) / rendered.height}px` : "";
    } catch (error) {
      if (!(error instanceof ChartError) && !(error instanceof LoadingData)) throw error;
      this.#stage.style.maxWidth = "";
      const message = document.createElement("p");
      message.className = "message";
      if (error instanceof LoadingData) {
        message.textContent = "Loading the chart's data…";
      } else {
        message.setAttribute("role", "alert");
        message.textContent = `This chart can't be drawn: ${error.message}`;
      }
      this.#chart.replaceChildren(message);
      this.#data.replaceChildren();
      this.#data.parentElement!.hidden = true;
      this.#hover = null;
    }
    this.#sourceNote.textContent = sourceNote;
    this.#sourceNote.hidden = sourceNote === "";
    // One tab stop for the marks; a press on it still selects the block.
    if (this.#hover) {
      this.#stage.tabIndex = 0;
      this.#stage.setAttribute("data-molat-selects-block", "");
    } else {
      this.#stage.removeAttribute("tabindex");
      this.#stage.removeAttribute("data-molat-selects-block");
    }
  }

  /** How many columns (line and area charts) or marks the keyboard can move between. */
  #itemCount(): number {
    const hover = this.#hover;
    return hover ? (hover.columns.length > 0 ? hover.columns.length : hover.marks.length) : 0;
  }

  /** The chart's units for a pointer position, or null while the chart has no size on screen. */
  #pointFromEvent(event: PointerEvent): { x: number; y: number } | null {
    const svg = this.#chart.querySelector("svg");
    const rect = svg?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return null;
    return { x: ((event.clientX - rect.left) * this.#size.width) / rect.width, y: ((event.clientY - rect.top) * this.#size.height) / rect.height };
  }

  #onPointer(event: PointerEvent): void {
    const hover = this.#hover;
    if (!hover || event.pointerType === "touch") return;
    const point = this.#pointFromEvent(event);
    if (!point) return;
    if (hover.columns.length > 0) {
      const plot = hover.plot;
      const isInside = plot !== null && point.x >= plot.x - 8 && point.x <= plot.x + plot.width + 8 && point.y >= plot.y - 8 && point.y <= plot.y + plot.height + 8;
      if (isInside) this.#showColumn(nearestColumn(hover.columns, point.x), point);
      else this.#hideTooltip();
      return;
    }
    let found = -1;
    let smallest = Infinity;
    hover.marks.forEach((mark, index) => {
      if (!isOverMark(mark, point.x, point.y)) return;
      const area = mark.sector ? 0 : mark.width * mark.height;
      if (area < smallest) {
        smallest = area;
        found = index;
      }
    });
    if (found < 0) this.#hideTooltip();
    else this.#showMark(found, point);
  }

  #onPointerLeave(): void {
    // With keyboard focus on the chart, the tooltip goes back to the mark the keys are on.
    if (this.shadowRoot!.activeElement === this.#stage && this.#active >= 0) this.#showActive();
    else this.#hideTooltip();
  }

  #onFocus(): void {
    if (this.#itemCount() === 0) return;
    if (this.#active < 0) this.#active = 0;
    this.#showActive();
  }

  #onKey(event: KeyboardEvent): void {
    // Keys on the Edit chart button are the button's.
    if (event.target !== this.#stage) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") {
      this.#hideTooltip();
      return;
    }
    if (event.key === "Enter" && this.hasAttribute("data-block-id") && !this.closest(".molat-slide")) {
      event.preventDefault();
      event.stopPropagation();
      this.#askToEdit();
      return;
    }
    const count = this.#itemCount();
    if (count === 0) return;
    let next: number;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = Math.min(count - 1, this.#active + 1);
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = Math.max(0, this.#active - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = count - 1;
    else return;
    event.preventDefault();
    event.stopPropagation();
    this.#active = next;
    this.#showActive();
  }

  #showActive(): void {
    const hover = this.#hover;
    if (!hover || this.#active < 0) return;
    if (hover.columns.length > 0) this.#showColumn(this.#active, null);
    else this.#showMark(this.#active, null);
  }

  #hideTooltip(): void {
    this.#tooltip.hidden = true;
    this.#crosshair.hidden = true;
    this.#ring.hidden = true;
    this.#dots.replaceChildren();
  }

  /** A position as percentages of the chart, so the overlay follows the chart as it scales. */
  #at(x: number, y: number): { left: string; top: string } {
    return { left: `${(x / this.#size.width) * 100}%`, top: `${(y / this.#size.height) * 100}%` };
  }

  #showColumn(index: number, point: { x: number; y: number } | null): void {
    const hover = this.#hover!;
    const column: HoverColumn | undefined = hover.columns[index];
    const plot = hover.plot;
    if (!column || !plot) return;
    this.#active = index;
    this.#ring.hidden = true;
    const top = this.#at(column.x, plot.y);
    this.#crosshair.style.left = top.left;
    this.#crosshair.style.top = top.top;
    this.#crosshair.style.height = `${(plot.height / this.#size.height) * 100}%`;
    this.#crosshair.hidden = false;
    this.#dots.replaceChildren(
      ...column.lines.map((line) => {
        const dot = document.createElement("div");
        dot.className = "dot";
        if (isChartColor(line.color)) dot.style.background = line.color;
        const at = this.#at(column.x, line.y);
        dot.style.left = at.left;
        dot.style.top = at.top;
        return dot;
      }),
    );
    this.#fillTooltip(column.heading, column.lines);
    this.#placeTooltip(column.x, point ? point.y : Math.min(...column.lines.map((line) => line.y)));
  }

  #showMark(index: number, point: { x: number; y: number } | null): void {
    const mark: HoverMark | undefined = this.#hover!.marks[index];
    if (!mark) return;
    this.#active = index;
    this.#crosshair.hidden = true;
    this.#dots.replaceChildren();
    const at = this.#at(mark.x, mark.y);
    this.#ring.style.left = at.left;
    this.#ring.style.top = at.top;
    this.#ring.style.width = `${(mark.width / this.#size.width) * 100}%`;
    this.#ring.style.height = `${(mark.height / this.#size.height) * 100}%`;
    this.#ring.hidden = false;
    this.#fillTooltip(mark.heading, mark.lines);
    this.#placeTooltip(point ? point.x : mark.x + mark.width / 2, point ? point.y : mark.y);
  }

  /** The tooltip's text. Everything from the data goes in as text, never as markup. */
  #fillTooltip(heading: string | undefined, lines: readonly { text: string; color?: string }[]): void {
    const rows: HTMLElement[] = [];
    if (heading) {
      const row = document.createElement("div");
      row.className = "tip-heading";
      row.textContent = heading;
      rows.push(row);
    }
    for (const line of lines) {
      const row = document.createElement("div");
      row.className = "tip-line";
      const swatch = document.createElement("span");
      swatch.className = "swatch";
      if (isChartColor(line.color)) swatch.style.background = line.color;
      const text = document.createElement("span");
      text.textContent = line.text;
      row.append(swatch, text);
      rows.push(row);
    }
    this.#tooltip.replaceChildren(...rows);
    this.#tooltip.hidden = false;
  }

  /** Puts the tooltip beside a point, on the side with more room, and no wider than that room. */
  #placeTooltip(x: number, y: number): void {
    const { left, top } = this.#at(x, y);
    const across = x / this.#size.width;
    const toLeft = across > 0.5;
    const above = y / this.#size.height > 0.7;
    this.#tooltip.style.left = left;
    this.#tooltip.style.top = top;
    this.#tooltip.style.maxWidth = `min(320px, calc(${(toLeft ? across : 1 - across) * 100}% - 12px))`;
    this.#tooltip.style.transform = `translate(${toLeft ? "calc(-100% - 12px)" : "12px"}, ${above ? "calc(-100% - 12px)" : "12px"})`;
  }
}

/** The index of the column whose x is nearest `x`; the columns run left to right. */
function nearestColumn(columns: readonly HoverColumn[], x: number): number {
  let low = 0;
  let high = columns.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (columns[middle]!.x < x) low = middle + 1;
    else high = middle;
  }
  if (low > 0 && Math.abs(columns[low - 1]!.x - x) <= Math.abs(columns[low]!.x - x)) return low - 1;
  return low;
}

define("molat-chart", MolatChart);

declare global {
  interface HTMLElementTagNameMap {
    "molat-chart": MolatChart;
  }
}
