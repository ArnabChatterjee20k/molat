// Loads `<molat-chart-panel>` when someone first asks to edit a chart: most visitors never do, and it is a large part.
import { CHART_EDIT_EVENT } from "./chart.ts";

const tag = "molat-chart-panel";
let loading: Promise<unknown> | undefined;

/** Loads the panel for the first Edit chart on a page that has its tag, then asks again: the panel that is there by then opens. */
function loadPanel(event: Event): void {
  const chart = event.composedPath()[0];
  if (loading !== undefined || customElements.get(tag) || !(chart instanceof Element)) return;
  if (![document, chart.getRootNode() as ParentNode].some((root) => root.querySelector(tag))) return;
  loading = import("./chart-panel.ts").then(
    () => void chart.dispatchEvent(new CustomEvent(CHART_EDIT_EVENT, { bubbles: true, composed: true, detail: (event as CustomEvent<unknown>).detail })),
    // The next Edit chart tries again.
    (error: unknown) => console.error("The chart panel could not be loaded.", error),
  ).finally(() => (loading = undefined));
}

if (typeof document !== "undefined") document.addEventListener(CHART_EDIT_EVENT, loadPanel);
