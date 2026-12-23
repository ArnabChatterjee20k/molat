import { CHART_TYPES, ChartError, DATA_FILE_LIMITS, fetchChartData, isChartSource, isChartUrlSource, LIGHT_THEME, MAX_INLINE_CSV_LENGTH, parseChartDataFile, parseChartSource, readCsv, renderChart, suggestChart, type ChartDataFile, type ChartType, type Table } from "@molat/charts";
import type { EditorController, JsonValue } from "@molat/engine";
import "@ui-sdk/web/popover";
import { CHART_EDIT_EVENT } from "./chart.ts";
import { findBlock } from "./doc-reading.ts";
import { define, EditorElement, setMarkup, uniqueId } from "./editor-element.ts";
import { forgetUpload, type ImageUploader } from "./image-upload.ts";
import { markInstant } from "./input-modality.ts";
import { screenRectOf, focusText } from "./shown-views.ts";
import { closeForReading, isReadOnly, runEdit } from "./read-only.ts";

type PopoverElement = HTMLElement & {
  open: boolean;
  api: { open(options?: { anchor?: unknown }): Promise<unknown>; close(): boolean };
};

/** A chart spec being edited: the fields the panel knows, and whatever else the block holds (kept as written). */
type SpecDraft = Record<string, unknown>;

/** The fields that say which columns a chart shows and how rows combine; changing the type may need new ones. */
const MAPPING_KEYS = ["x", "y", "series", "size", "lines", "lineScale", "aggregate", "filter", "sort", "stack", "bins"];

const TYPE_LABELS: Record<ChartType, string> = {
  column: "Column",
  bar: "Bar",
  line: "Line",
  area: "Area",
  scatter: "Scatter",
  bubble: "Bubble",
  pie: "Pie",
  donut: "Donut",
  histogram: "Histogram",
  combo: "Combo",
  kpi: "KPI",
  sparkline: "Sparkline",
  heatmap: "Heatmap",
  table: "Table",
};

/** Types whose series take a colour of their own. */
const COLORED_TYPES: readonly string[] = ["column", "bar", "line", "area", "scatter", "bubble", "combo", "sparkline", "histogram"];
/** Types that can't be split into series by a column. */
const UNSPLIT_TYPES: readonly string[] = ["histogram", "kpi", "sparkline", "table", "pie", "donut"];

/** Data longer than this is checked as it is typed only after a short pause, and gets no type previews. */
const LIVE_LIMIT = 20_000;
const PREVIEW_LIMIT = 50_000;
const PAUSE = 150;
const MAX_COLOR_ROWS = 8;
const LEGENDS = ["auto", "top", "bottom", "right", "none"];
const PALETTES = ["categorical", "sequential", "emphasis"];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A copy of JSON-like data, so edits to the draft never reach the document's own objects. */
const copyOf = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const NUMERIC = ["number", "percent", "currency"];

/** Whether the table and spec draw: the same check the chart block's commands make. */
function fits(table: Table, spec: unknown): boolean {
  try {
    renderChart(table, spec);
    return true;
  } catch (error) {
    if (error instanceof ChartError) return false;
    throw error;
  }
}

/** The message of the ChartError a table and spec raise, or null when they draw. */
function problemWith(table: Table, spec: unknown): string | null {
  try {
    renderChart(table, spec);
    return null;
  } catch (error) {
    if (error instanceof ChartError) return `This chart can't be drawn: ${error.message}`;
    throw error;
  }
}

/**
 * A spec of `type` for the table that draws: the current mapping when it fits, else the best of
 * the other ways to show the data as that type. Style (title, colours, legend, axes) and fields
 * this version doesn't know are kept. Null when the table can't be shown that way.
 */
export function specForType(table: Table, current: SpecDraft, type: ChartType): SpecDraft | null {
  const same = { ...current, type };
  if (fits(table, same)) return same;
  const style = { ...current };
  for (const key of MAPPING_KEYS) delete style[key];
  const columns = table.columns;
  const numbers = columns.filter((column) => NUMERIC.includes(column.type));
  const labels = columns.filter((column) => column.type === "category" || column.type === "date");
  const x = typeof current.x === "string" && columns.some((column) => column.name === current.x) ? (current.x as string) : (labels[0] ?? columns[0])?.name;
  const firstValue = numbers.find((column) => column.name !== x) ?? numbers[0];
  const mappings: SpecDraft[] = [];
  if (Array.isArray(current.y) && current.y.length > 1) mappings.push({ x: current.x, y: [current.y[0]] });
  if (x !== undefined && firstValue) mappings.push({ x, y: [firstValue.name] });
  for (const suggestion of suggestChart(table, { limit: 50 })) if (suggestion.spec.type === type) mappings.push(JSON.parse(JSON.stringify(suggestion.spec)) as SpecDraft);
  if (firstValue) mappings.push({ x: firstValue.name });
  if (x !== undefined && columns.length > 1) mappings.push({ x, y: columns.filter((column) => column.name !== x).map((column) => column.name) });
  mappings.push({});
  for (const mapping of mappings) {
    const candidate = { ...style, ...mapping, type };
    if (fits(table, candidate)) return candidate;
  }
  return null;
}

/**
 * `<molat-chart-panel>`: edits a chart block in a popover beside it. Point it at the element people
 * type in with `surface="id"` or the `surface` property; it opens from a chart's Edit chart button,
 * or Enter on a selected chart, and `edit()` opens it for the selected chart (or a block id).
 * The panel has a type picker with a preview of each type drawn from the chart's own data, column
 * mapping, style (title, axis titles, legend, palette, colours, labels) and a CSV editor that is
 * checked as it is typed. Apply sends what was edited (the spec, the data or both) to the `updateChart` command, so it is one undo
 * step; Cancel, Escape and a press outside discard it. It grows from the chart and, opened from the
 * keyboard, appears without animation.
 */
export class MolatChartPanel extends EditorElement {
  protected static override readonly earlyProperties = ["controller", "surface", "assets", "documentId"];

  #assets: ImageUploader | null = null;
  #documentId = "";
  #surface: HTMLElement | null = null;
  #boundTo: HTMLElement | null = null;
  readonly #csvId = uniqueId("molat-chart-csv");
  readonly #errorId = uniqueId("molat-chart-error");
  #blockId: string | null = null;
  #csv = "";
  #spec: SpecDraft = {};
  /** The spec and the data as the block held them when the panel opened: Apply sends only what differs, so a change a collaborator made meanwhile to the other one stays. */
  #opened = { spec: "", csv: "", file: "" };
  /** The data file the draft attaches, or null; the chart reads its data from it instead of the CSV text. */
  #file: ChartDataFile | null = null;
  /** What reading the attached file gave: the table, or why not; null while it is being read. */
  #fileRead: { table: Table | null; message: string | null } | null = null;
  #fileAbort: AbortController | null = null;
  #isUploading = false;
  /** Counts the times the panel opened or closed: an upload that finishes in another count is dropped. */
  #opening = 0;
  /** The file uploaded here that is not in the document yet. */
  #unsavedUpload: { readonly assets: ImageUploader; readonly url: string; readonly documentId: string } | null = null;
  /** The host of the address the chart follows, or null when it follows none. */
  #sourceHost: string | null = null;
  #table: Table | null = null;
  #csvError: string | null = null;
  #specError: string | null = null;
  #applyError: string | null = null;
  #note: string | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #isChecking = false;
  #lastRect = new DOMRect(0, 0, 0, 0);
  #parts!: {
    popover: PopoverElement;
    content: HTMLElement;
    form: HTMLFormElement;
    types: HTMLElement;
    mapping: HTMLElement;
    colors: HTMLElement;
    csv: HTMLTextAreaElement;
    error: HTMLElement;
    origin: HTMLElement;
    note: HTMLElement;
    apply: HTMLButtonElement;
    fileRow: HTMLElement;
    fileName: HTMLElement;
    attach: HTMLButtonElement;
    detach: HTMLButtonElement;
    fileInput: HTMLInputElement;
    settings: HTMLFieldSetElement;
    title: HTMLInputElement;
    axisX: HTMLInputElement;
    axisY: HTMLInputElement;
    legend: HTMLSelectElement;
    palette: HTMLSelectElement;
    labels: HTMLInputElement;
  };

  /** Where data files over the inline limit are uploaded (a backend's `assets`). Falls back to the `<molat-editor>`'s; without either, the panel offers no Attach a file. */
  get assets(): ImageUploader | null {
    return this.#assets ?? this.#editorElement()?.assets ?? null;
  }

  set assets(assets: ImageUploader | null | undefined) {
    this.#assets = assets ?? null;
    if (this.#parts) this.#paint({});
  }

  /** The id of the document, passed to `assets` with each upload. Falls back to the `<molat-editor>`'s. */
  get documentId(): string {
    return this.#documentId || this.#editorElement()?.documentId || "";
  }

  set documentId(documentId: string) {
    this.#documentId = documentId;
  }

  #editorElement(): { assets: ImageUploader | null; documentId: string } | null {
    return (this.surface?.closest?.("molat-editor") as unknown as { assets: ImageUploader | null; documentId: string } | null) ?? null;
  }

  get surface(): HTMLElement | null {
    if (this.#surface) return this.#surface;
    const id = this.getAttribute("surface");
    return id ? ((this.getRootNode() as Document).getElementById?.(id) ?? null) : null;
  }

  /** An element, or the id of one: frameworks set a `surface="id"` prop as this property. */
  set surface(surface: HTMLElement | string | null) {
    if (typeof surface === "string") {
      this.#surface = null;
      this.setAttribute("surface", surface);
    } else {
      this.#surface = surface;
    }
    if (this.controller && this.isConnected) this.#bind();
  }

  /** Whether the panel is open. */
  get isEditing(): boolean {
    return this.#parts?.popover.open ?? false;
  }

  /** Opens the panel for the chart block `blockId`, or the selected chart. Returns whether there was a chart to edit. */
  edit(blockId?: string): boolean {
    const controller = this.controller;
    if (!controller || !this.#parts || isReadOnly(controller)) return false;
    const selection = controller.selection;
    const id = blockId ?? (selection.kind === "blocks" && selection.blockIds.length === 1 ? selection.blockIds[0] : undefined);
    const block = id === undefined ? undefined : findBlock(controller.doc, id);
    const attrs = block?.attrs;
    if (!block || block.type !== "chart" || !attrs || typeof attrs.csv !== "string" || !isRecord(attrs.spec)) return false;
    this.#opening++;
    this.#dropUpload();
    this.#blockId = block.id;
    this.#csv = attrs.csv;
    this.#spec = copyOf(attrs.spec) as SpecDraft;
    this.#abortFile();
    this.#file = fileOf(attrs.file);
    this.#opened = { spec: JSON.stringify(this.#spec), csv: this.#csv, file: JSON.stringify(this.#file) };
    this.#sourceHost = sourceHostOf(attrs.source);
    this.#note = null;
    this.#isUploading = false;
    this.#applyError = null;
    this.#parts.csv.value = this.#csv;
    if (this.#file) this.#readFile();
    this.#check();
    this.#paint({ types: true, mapping: true, style: true });
    markInstant(this.#parts.content);
    const chartId = block.id;
    const anchor = {
      getBoundingClientRect: () => {
        const rect = screenRectOf(controller, chartId);
        if (rect) this.#lastRect = new DOMRect(rect.x, rect.y, rect.width, rect.height);
        return this.#lastRect;
      },
    };
    void this.#parts.popover.api.open({ anchor });
    return true;
  }

  protected build(): void {
    setMarkup(
      this,
      `
      <ui-popover class="molat-chart-panel">
        <ui-popover-content class="molat-popup molat-chart-panel-content" aria-label="Edit chart"
          side="bottom" align="start" side-offset="8" collision-padding="8" final-focus="none">
          <form class="molat-chart-form" novalidate>
            <div class="molat-chart-types" role="group" aria-label="Chart type"></div>
            <div class="molat-chart-body">
              <fieldset class="molat-chart-settings">
                <div class="molat-chart-mapping"></div>
                <label class="molat-chart-field"><span>Title</span><input class="molat-chart-input" type="text" data-field="title" maxlength="2000" autocomplete="off" /></label>
                <label class="molat-chart-field"><span>Horizontal axis title</span><input class="molat-chart-input" type="text" data-field="axisX" maxlength="200" autocomplete="off" /></label>
                <label class="molat-chart-field"><span>Vertical axis title</span><input class="molat-chart-input" type="text" data-field="axisY" maxlength="200" autocomplete="off" /></label>
                <label class="molat-chart-field"><span>Legend</span><select class="molat-chart-input" data-field="legend">${LEGENDS.map((value) => `<option value="${value}">${value[0]!.toUpperCase()}${value.slice(1)}</option>`).join("")}</select></label>
                <label class="molat-chart-field"><span>Palette</span><select class="molat-chart-input" data-field="palette">${PALETTES.map((value) => `<option value="${value}">${value[0]!.toUpperCase()}${value.slice(1)}</option>`).join("")}</select></label>
                <label class="molat-chart-check"><input type="checkbox" data-field="labels" /><span>Value labels</span></label>
                <div class="molat-chart-colors"></div>
              </fieldset>
              <div class="molat-chart-data">
                <label class="molat-chart-label" for="${this.#csvId}">Data (CSV)</label>
                <p class="molat-chart-origin" hidden></p>
                <div class="molat-chart-file" hidden>
                  <span class="molat-chart-file-name"></span>
                  <button type="button" class="molat-button molat-chart-text-button" data-action="detach">Remove file</button>
                </div>
                <button type="button" class="molat-button molat-chart-text-button molat-chart-attach" data-action="attach" hidden>Attach a file</button>
                <input type="file" class="molat-chart-file-input" accept=".csv,.tsv,.txt,text/csv,text/plain" hidden tabindex="-1" />
                <textarea id="${this.#csvId}" class="molat-chart-csv" rows="12" spellcheck="false" wrap="off" autocomplete="off"></textarea>
                <p class="molat-chart-error" id="${this.#errorId}" hidden></p>
                <p class="molat-chart-note" hidden></p>
              </div>
            </div>
            <div class="molat-chart-actions">
              <button type="button" class="molat-button molat-chart-text-button" data-action="cancel">Cancel</button>
              <button type="submit" class="molat-button molat-chart-text-button" data-action="apply">Apply</button>
            </div>
          </form>
        </ui-popover-content>
      </ui-popover>
    `,
    );
    const field = (name: string) => this.querySelector(`[data-field="${name}"]`)!;
    this.#parts = {
      popover: this.querySelector("ui-popover")!,
      content: this.querySelector("ui-popover-content")!,
      form: this.querySelector("form")!,
      types: this.querySelector(".molat-chart-types")!,
      mapping: this.querySelector(".molat-chart-mapping")!,
      colors: this.querySelector(".molat-chart-colors")!,
      csv: this.querySelector("textarea")!,
      error: this.querySelector(".molat-chart-error")!,
      origin: this.querySelector(".molat-chart-origin")!,
      note: this.querySelector(".molat-chart-note")!,
      apply: this.querySelector('[data-action="apply"]')!,
      fileRow: this.querySelector(".molat-chart-file")!,
      fileName: this.querySelector(".molat-chart-file-name")!,
      attach: this.querySelector('[data-action="attach"]')!,
      detach: this.querySelector('[data-action="detach"]')!,
      fileInput: this.querySelector(".molat-chart-file-input")!,
      settings: this.querySelector("fieldset")!,
      title: field("title") as HTMLInputElement,
      axisX: field("axisX") as HTMLInputElement,
      axisY: field("axisY") as HTMLInputElement,
      legend: field("legend") as HTMLSelectElement,
      palette: field("palette") as HTMLSelectElement,
      labels: field("labels") as HTMLInputElement,
    };
    const { form, csv, popover, content, types } = this.#parts;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      this.#apply();
    });
    this.querySelector('[data-action="cancel"]')!.addEventListener("click", () => this.#close());
    csv.addEventListener("input", () => this.#onCsvInput());
    this.#parts.attach.addEventListener("click", () => {
      if (!this.#isUploading) this.#parts.fileInput.click();
    });
    this.#parts.fileInput.addEventListener("change", () => {
      const chosen = this.#parts.fileInput.files?.[0];
      this.#parts.fileInput.value = "";
      if (chosen) void this.#attachFile(chosen);
    });
    this.#parts.detach.addEventListener("click", () => this.#detachFile());
    types.addEventListener("click", (event) => {
      const button = (event.target as Element).closest<HTMLButtonElement>("button[data-type]");
      if (button && !button.disabled) this.#switchType(button.dataset.type as ChartType);
    });
    // Mapping and style fields: one handler reads the field that changed into the draft.
    form.addEventListener("change", (event) => this.#onField(event.target as HTMLElement));
    form.addEventListener("input", (event) => {
      const target = event.target as HTMLElement;
      if (target instanceof HTMLInputElement && target.type === "text") this.#onField(target);
    });
    this.#parts.colors.addEventListener("click", (event) => {
      const button = (event.target as Element).closest<HTMLButtonElement>("button[data-series]");
      if (button) this.#setColor(button.dataset.series!, button.dataset.color ?? null);
    });
    popover.addEventListener("openchange", (event) => {
      const { value, reason } = (event as CustomEvent).detail;
      if (value) return;
      clearTimeout(this.#timer);
      this.#abortFile();
      this.#opening++;
      this.#dropUpload();
      this.#blockId = null;
      if (reason === "imperative") return;
      markInstant(content);
      if (reason === "escape-key" && this.controller) focusText(this.controller);
    });
  }

  protected update(controller: EditorController): void {
    this.#bind();
    // The chart was deleted while the panel was open (by a collaborator, or an undo), or the text became read-only: there is nothing left to edit.
    if (this.#blockId !== null && (isReadOnly(controller) || findBlock(controller.doc, this.#blockId)?.type !== "chart")) closeForReading(controller, this.#parts.popover, this.#parts.content);
  }

  protected override release(): void {
    // The draft is of the old controller's chart, and its upload goes, so Apply must not stay possible.
    if (this.#blockId !== null) this.#parts.popover.api.close();
    this.#opening++;
    this.#dropUpload();
    this.#unbind();
  }

  #bind(): void {
    const surface = this.surface;
    if (surface === this.#boundTo) return;
    this.#unbind();
    if (!surface) return;
    surface.addEventListener(CHART_EDIT_EVENT, this.#onEditRequest);
    surface.addEventListener("keydown", this.#onKeyDown, true);
    this.#boundTo = surface;
  }

  #unbind(): void {
    this.#boundTo?.removeEventListener(CHART_EDIT_EVENT, this.#onEditRequest);
    this.#boundTo?.removeEventListener("keydown", this.#onKeyDown, true);
    this.#boundTo = null;
  }

  readonly #onEditRequest = (event: Event): void => {
    const blockId = (event as CustomEvent<{ blockId?: unknown }>).detail?.blockId;
    if (typeof blockId === "string" && this.edit(blockId)) event.stopPropagation();
  };

  /** Enter on a selected chart block opens the panel, before the editor treats it as typing. */
  readonly #onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    const controller = this.controller;
    if (!controller || controller.selection.kind !== "blocks" || controller.selection.blockIds.length !== 1) return;
    if (findBlock(controller.doc, controller.selection.blockIds[0]!)?.type !== "chart") return;
    // The chart's own controls (Edit chart, Show data, the marks) handle their Enter.
    if (event.composedPath().some((target) => target instanceof Element && target.localName === "molat-chart")) return;
    if (this.edit()) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  /** Reads the CSV and the spec against it. */
  #check(): void {
    this.#table = null;
    this.#csvError = null;
    this.#specError = null;
    if (this.#file) {
      // The data is the attached file's: its rows, read when it was attached or the panel opened.
      if (this.#fileRead?.table) this.#table = this.#fileRead.table;
      else if (this.#fileRead?.message) this.#csvError = this.#fileRead.message;
      if (this.#table) this.#specError = problemWith(this.#table, this.#spec);
      return;
    }
    const csv = this.#csv;
    if (csv.length > MAX_INLINE_CSV_LENGTH) {
      this.#csvError = `The data is ${csv.length} characters; a chart keeps at most ${MAX_INLINE_CSV_LENGTH}.`;
      return;
    }
    try {
      // Data the person has not edited is what the block stores, which always starts with a header row.
      this.#table = readCsv(csv, { limits: { maxLength: MAX_INLINE_CSV_LENGTH }, ...(csv === this.#opened.csv ? { header: true } : {}) });
    } catch (error) {
      if (!(error instanceof ChartError)) throw error;
      this.#csvError = error.message;
      return;
    }
    this.#specError = problemWith(this.#table, this.#spec);
  }

  #onCsvInput(): void {
    this.#csv = this.#parts.csv.value;
    this.#applyError = null;
    clearTimeout(this.#timer);
    if (this.#csv.length <= LIVE_LIMIT) {
      this.#afterCsvChange();
      return;
    }
    this.#isChecking = true;
    this.#paint({});
    this.#timer = setTimeout(() => this.#afterCsvChange(), PAUSE);
  }

  /** Checks the new data. When the settings no longer fit its columns, the best chart for it replaces them. */
  #afterCsvChange(): void {
    this.#isChecking = false;
    this.#check();
    this.#note = null;
    if (this.#table && this.#specError) {
      const type = typeof this.#spec.type === "string" && (CHART_TYPES as readonly string[]).includes(this.#spec.type) ? (this.#spec.type as ChartType) : "table";
      const repaired = specForType(this.#table, this.#spec, type) ?? specForType(this.#table, this.#spec, "table");
      if (repaired) {
        this.#spec = repaired;
        this.#specError = null;
        this.#note = "The chart's settings were changed to fit the new data.";
      }
    }
    this.#paint({ types: true, mapping: true, style: true });
  }

  #switchType(type: ChartType): void {
    if (!this.#table) return;
    const next = specForType(this.#table, this.#spec, type);
    if (!next) return;
    this.#spec = next;
    this.#note = null;
    this.#applyError = null;
    this.#check();
    this.#paint({ types: true, mapping: true, style: true });
  }

  #columnNames(): string[] {
    return this.#table?.columns.map((column) => column.name) ?? [];
  }

  /** Reads one control into the draft. */
  #onField(target: HTMLElement): void {
    const name = target.getAttribute("data-field");
    if (name === null || !this.#table) return;
    const spec = this.#spec;
    const names = this.#columnNames();
    const setText = (key: string, value: string) => {
      if (value === "") delete spec[key];
      else spec[key] = value;
    };
    const setAxis = (axis: "x" | "y", value: string) => {
      const axes = isRecord(spec.axes) ? { ...spec.axes } : {};
      const current = isRecord(axes[axis]) ? { ...(axes[axis] as Record<string, unknown>) } : {};
      if (value === "") delete current.title;
      else current.title = value;
      if (Object.keys(current).length === 0) delete axes[axis];
      else axes[axis] = current;
      if (Object.keys(axes).length === 0) delete spec.axes;
      else spec.axes = axes;
    };
    let rebuilds = false;
    if (name === "title") setText("title", (target as HTMLInputElement).value);
    else if (name === "axisX") setAxis("x", (target as HTMLInputElement).value);
    else if (name === "axisY") setAxis("y", (target as HTMLInputElement).value);
    else if (name === "legend") {
      const value = (target as HTMLSelectElement).value;
      if (value === "auto") delete spec.legend;
      else spec.legend = value;
    } else if (name === "palette") {
      const value = (target as HTMLSelectElement).value;
      if (value === "categorical") delete spec.palette;
      else spec.palette = value;
      rebuilds = true;
    } else if (name === "labels") {
      if ((target as HTMLInputElement).checked) spec.labels = true;
      else delete spec.labels;
    } else if (name === "x" || name === "series" || name === "size") {
      const value = (target as HTMLSelectElement).value;
      if (value === "") delete spec[name];
      else spec[name] = names[Number(value)];
      rebuilds = true;
    } else if (name === "y") {
      const checked = [...this.#parts.mapping.querySelectorAll<HTMLInputElement>('input[data-field="y"]')].filter((box) => box.checked).map((box) => names[Number(box.value)]!);
      if (checked.length === 0) delete spec.y;
      else spec.y = checked;
      rebuilds = true;
    } else return;
    this.#applyError = null;
    this.#note = null;
    this.#specError = problemWith(this.#table, spec);
    this.#paint({ types: rebuilds, mapping: false, colors: rebuilds });
  }

  #setColor(series: string, color: string | null): void {
    const colors = isRecord(this.#spec.colors) ? { ...(this.#spec.colors as Record<string, string>) } : {};
    if (color === null) delete colors[series];
    else colors[series] = color;
    if (Object.keys(colors).length === 0) delete this.#spec.colors;
    else this.#spec.colors = colors;
    this.#applyError = null;
    this.#paint({ colors: true });
  }

  /** The names of the series the chart draws, for choosing their colours. */
  #seriesNames(): string[] {
    const table = this.#table;
    const spec = this.#spec;
    if (!table || typeof spec.type !== "string" || !COLORED_TYPES.includes(spec.type)) return [];
    if (spec.type === "histogram") return typeof spec.x === "string" ? [spec.x] : [];
    if (typeof spec.series === "string" && !UNSPLIT_TYPES.includes(spec.type)) {
      const column = table.columns.find((candidate) => candidate.name === spec.series);
      const seen = new Set<string>();
      for (const value of column?.cells ?? []) {
        const label = String(value).trim();
        if (label !== "") seen.add(label);
        if (seen.size >= MAX_COLOR_ROWS) break;
      }
      return [...seen];
    }
    return Array.isArray(spec.y) ? spec.y.filter((name): name is string => typeof name === "string").slice(0, MAX_COLOR_ROWS) : [];
  }

  /** Shows the draft: errors, Apply's state, and the parts that depend on what changed. */
  #paint(parts: { types?: boolean; mapping?: boolean; style?: boolean; colors?: boolean }): void {
    const { csv, error, origin, note, apply, settings, fileRow, fileName, attach } = this.#parts;
    const hasFile = this.#file !== null;
    csv.hidden = hasFile;
    fileRow.hidden = !hasFile;
    fileName.textContent = this.#file ? (this.#file.name ?? this.#file.url) : "";
    attach.hidden = hasFile || this.assets === null;
    // Not `disabled`: that would drop the focus of the button the person just pressed.
    attach.setAttribute("aria-disabled", String(this.#isUploading));
    const message = this.#csvError ?? this.#specError ?? this.#applyError;
    error.hidden = message === null;
    error.textContent = message ?? "";
    if (this.#csvError !== null) {
      csv.setAttribute("aria-invalid", "true");
      csv.setAttribute("aria-describedby", this.#errorId);
    } else {
      csv.removeAttribute("aria-invalid");
      csv.removeAttribute("aria-describedby");
    }
    origin.hidden = this.#sourceHost === null;
    origin.textContent = this.#sourceHost === null ? "" : `Data from ${this.#sourceHost}. If you change the data here, the chart stops following that address.`;
    note.hidden = this.#note === null;
    note.textContent = this.#note ?? "";
    settings.disabled = this.#table === null;
    apply.disabled = this.#isChecking || this.#isUploading || (hasFile && this.#fileRead === null) || this.#csvError !== null || this.#specError !== null;
    if (parts.types) this.#paintTypes();
    if (parts.mapping) this.#paintMapping();
    if (parts.style) this.#paintStyle();
    if (parts.mapping || parts.colors || parts.style) this.#paintColors();
  }

  #paintTypes(): void {
    const { types } = this.#parts;
    const table = this.#table;
    const current = this.#spec.type;
    const showsPreviews = table !== null && this.#csv.length <= PREVIEW_LIMIT;
    if (types.children.length === 0) {
      for (const type of CHART_TYPES) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "molat-chart-type";
        button.dataset.type = type;
        const preview = document.createElement("span");
        preview.className = "molat-chart-preview";
        const label = document.createElement("span");
        label.textContent = TYPE_LABELS[type];
        button.append(preview, label);
        types.append(button);
      }
    }
    for (const button of types.querySelectorAll<HTMLButtonElement>("button[data-type]")) {
      const type = button.dataset.type as ChartType;
      button.setAttribute("aria-pressed", String(type === current));
      const preview = button.querySelector<HTMLElement>(".molat-chart-preview")!;
      if (!table) {
        button.disabled = true;
        preview.replaceChildren();
        continue;
      }
      if (!showsPreviews) {
        button.disabled = false;
        preview.replaceChildren();
        continue;
      }
      const candidate = specForType(table, this.#spec, type);
      button.disabled = candidate === null;
      if (!candidate) {
        preview.replaceChildren();
        continue;
      }
      const plain: SpecDraft = { ...candidate, legend: "none" };
      for (const key of ["title", "caption", "alt", "source", "axes", "labels"]) delete plain[key];
      try {
        // The preview is the same renderer as the chart, so its text is escaped there.
        setMarkup(preview, renderChart(table, plain, { theme: "page", width: 200, height: 120, id: `${this.#csvId}-${type}` }).svg);
      } catch (error) {
        if (!(error instanceof ChartError)) throw error;
        preview.replaceChildren();
      }
    }
  }

  /** The column pickers for the current type. */
  #paintMapping(): void {
    const { mapping } = this.#parts;
    const spec = this.#spec;
    const type = typeof spec.type === "string" ? spec.type : "";
    const names = this.#columnNames();
    const rows: HTMLElement[] = [];
    const picker = (field: string, label: string, noneLabel: string): HTMLElement => {
      const wrapper = document.createElement("label");
      wrapper.className = "molat-chart-field";
      const text = document.createElement("span");
      text.textContent = label;
      const select = document.createElement("select");
      select.className = "molat-chart-input";
      select.dataset.field = field;
      const none = document.createElement("option");
      none.value = "";
      none.textContent = noneLabel;
      select.append(none);
      names.forEach((name, index) => {
        const option = document.createElement("option");
        option.value = String(index);
        option.textContent = name;
        select.append(option);
      });
      const chosen = spec[field];
      select.value = typeof chosen === "string" && names.includes(chosen) ? String(names.indexOf(chosen)) : "";
      wrapper.append(text, select);
      return wrapper;
    };
    rows.push(picker("x", type === "histogram" ? "Column" : "Horizontal axis (x)", "None"));
    if (type !== "histogram") {
      const group = document.createElement("fieldset");
      group.className = "molat-chart-values";
      const legend = document.createElement("legend");
      legend.textContent = "Values (y)";
      group.append(legend);
      const chosen = Array.isArray(spec.y) ? spec.y : [];
      names.forEach((name, index) => {
        const label = document.createElement("label");
        label.className = "molat-chart-check";
        const box = document.createElement("input");
        box.type = "checkbox";
        box.dataset.field = "y";
        box.value = String(index);
        box.checked = chosen.includes(name);
        const text = document.createElement("span");
        text.textContent = name;
        label.append(box, text);
        group.append(label);
      });
      rows.push(group);
    }
    if (!UNSPLIT_TYPES.includes(type)) rows.push(picker("series", type === "heatmap" ? "Rows" : "Split into series by", "None"));
    if (type === "bubble") rows.push(picker("size", "Bubble size", "None"));
    mapping.replaceChildren(...rows);
  }

  /** The style fields, from the draft. Not run while one is typed in, so the caret stays put. */
  #paintStyle(): void {
    const { title, axisX, axisY, legend, palette, labels } = this.#parts;
    const spec = this.#spec;
    const axes = isRecord(spec.axes) ? spec.axes : {};
    const axisTitle = (axis: unknown) => (isRecord(axis) && typeof axis.title === "string" ? axis.title : "");
    title.value = typeof spec.title === "string" ? spec.title : "";
    axisX.value = axisTitle(axes.x);
    axisY.value = axisTitle(axes.y);
    legend.value = typeof spec.legend === "string" && LEGENDS.includes(spec.legend) ? spec.legend : "auto";
    palette.value = typeof spec.palette === "string" && PALETTES.includes(spec.palette) ? spec.palette : "categorical";
    labels.checked = spec.labels === true;
  }

  /** A row of colours from the chart's palette for each series. */
  #paintColors(): void {
    const { colors } = this.#parts;
    const chosen = isRecord(this.#spec.colors) ? (this.#spec.colors as Record<string, unknown>) : {};
    const rows = this.#seriesNames().map((name) => {
      const row = document.createElement("div");
      row.className = "molat-chart-color-row";
      const label = document.createElement("span");
      label.className = "molat-chart-color-name";
      label.textContent = name;
      const group = document.createElement("span");
      group.className = "molat-chart-swatches";
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", `Colour of ${name}`);
      const choices: (string | null)[] = [null, ...LIGHT_THEME.series];
      for (const color of choices) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = color === null ? "molat-chart-swatch molat-chart-swatch-auto" : "molat-chart-swatch";
        button.dataset.series = name;
        if (color !== null) {
          button.dataset.color = color;
          button.style.background = color;
        }
        button.textContent = color === null ? "Auto" : "";
        const selected = color === null ? typeof chosen[name] !== "string" : chosen[name] === color;
        button.setAttribute("aria-pressed", String(selected));
        button.setAttribute("aria-label", color === null ? `Automatic colour for ${name}` : `${color} for ${name}`);
        group.append(button);
      }
      row.append(label, group);
      return row;
    });
    colors.replaceChildren(...rows);
  }

  #abortFile(): void {
    this.#fileAbort?.abort();
    this.#fileAbort = null;
    this.#fileRead = null;
  }

  /** Reads the attached file's rows for the settings and previews. */
  #readFile(): void {
    const file = this.#file;
    this.#abortFile();
    if (!file) return;
    const abort = new AbortController();
    this.#fileAbort = abort;
    fetchChartData(file, { signal: abort.signal }).then(
      (table) => {
        if (this.#fileAbort !== abort) return;
        this.#fileRead = { table, message: null };
        this.#afterCsvChange();
      },
      (error: unknown) => {
        if (this.#fileAbort !== abort) return;
        this.#fileRead = { table: null, message: error instanceof ChartError ? error.message : "The data file could not be read." };
        this.#afterCsvChange();
      },
    );
  }

  /**
   * A file the person chose. Data that fits in the block goes into the CSV box as it is; larger data is
   * uploaded to the backend's assets and the block keeps its address.
   */
  async #attachFile(chosen: File): Promise<void> {
    const assets = this.assets;
    if (!assets || this.#isUploading) return;
    this.#applyError = null;
    this.#note = null;
    if (chosen.size > DATA_FILE_LIMITS.maxBytes) {
      this.#applyError = `That file is over ${DATA_FILE_LIMITS.maxBytes / 1_000_000} MB. Choose a smaller one.`;
      this.#paint({});
      return;
    }
    const opening = this.#opening;
    const documentId = this.documentId;
    this.#isUploading = true;
    this.#paint({});
    let url: string;
    try {
      if (chosen.size <= MAX_INLINE_CSV_LENGTH) {
        const text = await chosen.text();
        if (this.#opening !== opening) return;
        if (text.length <= MAX_INLINE_CSV_LENGTH) {
          this.#isUploading = false;
          this.#csv = text;
          this.#parts.csv.value = text;
          this.#afterCsvChange();
          return;
        }
      }
      url = (await assets.upload(chosen, { documentId, name: chosen.name })).url;
    } catch (error) {
      if (this.#opening !== opening) return;
      const kind = typeof error === "object" && error !== null ? (error as { kind?: unknown }).kind : undefined;
      this.#isUploading = false;
      this.#applyError = kind === "too-large" ? "The server refused that file as too large. Choose a smaller one." : "Couldn't upload that file. Try again.";
      this.#paint({});
      return;
    }
    if (this.#opening !== opening) return forgetUpload(assets, url, documentId);
    this.#isUploading = false;
    try {
      // A server may answer with an address on its own origin; the chart keeps the full address.
      const absolute = typeof url === "string" && /^\/(?!\/)/.test(url) && typeof location !== "undefined" ? new URL(url, location.href).href : url;
      this.#file = parseChartDataFile({ url: absolute, name: chosen.name.slice(0, 200) });
    } catch (error) {
      if (!(error instanceof ChartError)) throw error;
      forgetUpload(assets, url, documentId);
      this.#applyError = "The server returned a file address that can't be used.";
      this.#paint({});
      return;
    }
    this.#dropUpload();
    this.#unsavedUpload = { assets, url, documentId };
    this.#csv = "";
    this.#readFile();
    this.#check();
    const { attach, detach } = this.#parts;
    const hadFocus = attach === attach.ownerDocument.activeElement;
    this.#paint({ types: true, mapping: true, style: true });
    // Attach a file is hidden now; focus elsewhere in the panel (the person moved on during the upload) stays.
    if (hadFocus) detach.focus();
  }

  /** Deletes the file uploaded here from the store, unless Apply put it in the document. */
  #dropUpload(): void {
    const upload = this.#unsavedUpload;
    this.#unsavedUpload = null;
    if (upload) forgetUpload(upload.assets, upload.url, upload.documentId);
  }

  /** Takes the attached file off; the CSV box takes its place, empty. */
  #detachFile(): void {
    this.#abortFile();
    this.#dropUpload();
    this.#file = null;
    this.#csv = "";
    this.#parts.csv.value = "";
    this.#applyError = null;
    this.#afterCsvChange();
    // The pressed button is hidden now.
    this.#parts.csv.focus();
  }

  #apply(): void {
    const controller = this.controller;
    const blockId = this.#blockId;
    if (!controller || blockId === null || this.#parts.apply.disabled) return;
    const edited: Record<string, unknown> = {};
    if (JSON.stringify(this.#spec) !== this.#opened.spec) edited.spec = this.#spec;
    if (this.#file) {
      if (JSON.stringify(this.#file) !== this.#opened.file) edited.file = this.#file;
    } else if (this.#csv !== this.#opened.csv || this.#opened.file !== "null") {
      // Data typed in, or the attached file taken off: the text replaces it.
      edited.csv = this.#csv;
    }
    if (Object.keys(edited).length > 0) {
      const result = runEdit(controller, "updateChart", { blockId, ...edited });
      if (!result.ok) {
        this.#applyError = result.error.message;
        this.#paint({});
        return;
      }
      // In the document now, and so in its history: it stays, whatever happens to the chart.
      this.#unsavedUpload = null;
    }
    this.#finish(controller);
  }

  #close(): void {
    const controller = this.controller;
    if (controller) this.#finish(controller);
    else this.#parts.popover.api.close();
  }

  #finish(controller: EditorController): void {
    markInstant(this.#parts.content);
    clearTimeout(this.#timer);
    this.#parts.popover.api.close();
    focusText(controller);
  }
}

/** The data file a block's `file` attr holds, or null when it has none or it is not a usable one. */
function fileOf(value: unknown): ChartDataFile | null {
  if (value === undefined || value === null) return null;
  try {
    return parseChartDataFile(value);
  } catch (error) {
    if (error instanceof ChartError) return null;
    throw error;
  }
}

/** The host a block's `source` attr names, or null when the chart does not follow a URL. */
function sourceHostOf(value: JsonValue | undefined): string | null {
  if (value === undefined || !isChartSource(value)) return null;
  const source = parseChartSource(value);
  return isChartUrlSource(source) ? new URL(source.url).host : null;
}

define("molat-chart-panel", MolatChartPanel);

declare global {
  interface HTMLElementTagNameMap {
    "molat-chart-panel": MolatChartPanel;
  }
}
