import type { EditorController } from "@molat/engine";
import { CHART_EDIT_EVENT, chartAtEnter } from "./chart.ts";
import type { MolatChartPanel } from "./chart-panel.ts";
import { findBlock } from "./doc-reading.ts";
import { define, SurfaceElement } from "./editor-element.ts";
import type { ImageUploader } from "./image-upload.ts";
import { isReadOnly, shownView } from "./shown-views.ts";

/** The panel itself, inside this element once it is loaded. Its usual name is taken by this element. */
const loadedTag = "molat-loaded-chart-panel";

/**
 * `<molat-chart-panel>` on a page that imports `@molat/elements/editing`. It is used like the panel, and loads it when
 * someone first asks to edit a chart: most visitors never do, and the panel is a large part. The chart asked for last is
 * the one that opens, unless the person pressed something else while it loaded.
 */
class ChartPanelOnDemand extends SurfaceElement {
  protected static override readonly earlyProperties = ["controller", "surface", "assets", "documentId"];

  #assets: ImageUploader | null = null;
  #documentId = "";
  #boundTo: HTMLElement | null = null;
  #panel: MolatChartPanel | null = null;
  #isLoading = false;
  /** The chart to open once the panel is there. */
  #asked: string | null = null;

  get assets(): ImageUploader | null {
    return this.#panel ? this.#panel.assets : this.#assets;
  }

  set assets(assets: ImageUploader | null | undefined) {
    this.#assets = assets ?? null;
    if (this.#panel) this.#panel.assets = this.#assets;
  }

  get documentId(): string {
    return this.#panel ? this.#panel.documentId : this.#documentId;
  }

  set documentId(documentId: string) {
    this.#documentId = documentId;
    if (this.#panel) this.#panel.documentId = documentId;
  }

  /** Whether the panel is open. */
  get isEditing(): boolean {
    return this.#panel?.isEditing ?? false;
  }

  /** Opens the panel for the chart block `blockId`, or the selected chart. Returns whether there was a chart to edit. */
  edit(blockId?: string): boolean {
    if (this.#panel) return this.#panel.edit(blockId);
    const { controller } = this;
    if (!controller || isReadOnly(controller)) return false;
    const { selection } = controller;
    const id = blockId ?? (selection.kind === "blocks" && selection.blockIds.length === 1 ? selection.blockIds[0] : undefined);
    if (id === undefined || findBlock(controller.doc, id)?.type !== "chart") return false;
    this.#asked = id;
    if (!this.#isLoading) void this.#load(controller);
    return true;
  }

  protected build(): void {}

  protected update(controller: EditorController): void {
    if (this.#panel) this.#panel.controller = controller;
    this.connectSurface();
  }

  protected override release(): void {
    this.#asked = null;
    this.#listenOn(null);
    if (this.#panel) this.#panel.controller = null;
  }

  protected connectSurface(): void {
    if (this.#panel) this.#panel.surface = this.surface;
    else this.#listenOn(this.surface);
  }

  async #load(controller: EditorController): Promise<void> {
    this.#isLoading = true;
    const events = ["keydown", "pointerdown"] as const;
    const page = this.ownerDocument;
    // Before what the press does, so one that asks for a chart counts.
    for (const name of events) page.addEventListener(name, this.#forget, true);
    try {
      const { MolatChartPanel } = await import("./chart-panel.ts");
      if (!customElements.get(loadedTag)) customElements.define(loadedTag, class extends MolatChartPanel {});
      const panel = page.createElement(loadedTag) as MolatChartPanel;
      this.#listenOn(null);
      this.#panel = panel;
      Object.assign(panel, { assets: this.#assets, documentId: this.#documentId, surface: this.surface, controller: this.controller });
      this.append(panel);
      if (this.#asked !== null) panel.edit(this.#asked);
    } catch (error) {
      console.error("The chart panel could not be loaded.", error);
      if (this.#asked !== null) shownView(controller)?.tellRefused({ command: "updateChart", error: { code: "not_loaded", message: "The chart panel could not be loaded." } });
    } finally {
      this.#asked = null;
      this.#isLoading = false;
      for (const name of events) page.removeEventListener(name, this.#forget, true);
    }
  }

  readonly #forget = (): void => {
    this.#asked = null;
  };

  #listenOn(surface: HTMLElement | null): void {
    if (surface === this.#boundTo) return;
    this.#boundTo?.removeEventListener(CHART_EDIT_EVENT, this.#onEditRequest);
    this.#boundTo?.removeEventListener("keydown", this.#onKeyDown, true);
    surface?.addEventListener(CHART_EDIT_EVENT, this.#onEditRequest);
    surface?.addEventListener("keydown", this.#onKeyDown, true);
    this.#boundTo = surface;
  }

  readonly #onEditRequest = (event: Event): void => {
    const blockId = (event as CustomEvent<{ blockId?: unknown }>).detail?.blockId;
    if (typeof blockId === "string" && this.edit(blockId)) event.stopPropagation();
  };

  /** Enter on a selected chart asks for the panel. The editor would put a new line in the chart's place. */
  readonly #onKeyDown = (event: KeyboardEvent): void => {
    const blockId = this.controller && chartAtEnter(event, this.controller);
    if (!blockId || !this.edit(blockId)) return;
    event.preventDefault();
    event.stopPropagation();
  };
}

define("molat-chart-panel", ChartPanelOnDemand);
