import type { MolatChart } from "./chart.ts";

/** Where a key moves in a deck, or null if it isn't a slide key. Shared by the deck and the presenter window. */
export type SlideStep = "next" | "previous" | "first" | "last";

export function slideStep(event: KeyboardEvent): SlideStep | null {
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  const key = event.key;
  if (key === "ArrowRight" || key === "ArrowDown" || key === "PageDown" || key === "Enter" || (key === " " && !event.shiftKey) || key === "n") return "next";
  if (key === "ArrowLeft" || key === "ArrowUp" || key === "PageUp" || key === "Backspace" || (key === " " && event.shiftKey) || key === "p") return "previous";
  if (key === "Home") return "first";
  if (key === "End") return "last";
  return null;
}

/** The share of the slide's height a chart takes, and the least it is brought down to before the text around it is scaled down too. */
const CHART_HEIGHT = 0.62;
const SMALLEST_CHART_HEIGHT = 0.35;

/** Makes a slide's content fit its 16:9 frame: first its charts give up height, then everything is scaled down (`transform`). */
export function fitSlide(slide: HTMLElement, body: HTMLElement): void {
  body.style.removeProperty("--molat-fit");
  if (!slide.clientHeight || !slide.clientWidth) return;
  const style = getComputedStyle(slide);
  const height = slide.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  const width = slide.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  if (height <= 0 || width <= 0) return;
  const charts = [...body.querySelectorAll<MolatChart>("molat-chart")];
  const giveCharts = (room: number) => {
    for (const chart of charts) chart.frame = { width: chart.clientWidth, height: Math.floor(room) };
  };
  if (charts.length > 0) {
    const tallest = slide.clientHeight * CHART_HEIGHT;
    giveCharts(tallest);
    const excess = body.scrollHeight - height;
    if (excess > 0) giveCharts(Math.max(slide.clientHeight * SMALLEST_CHART_HEIGHT, tallest - Math.ceil(excess / charts.length)));
  }
  const scale = Math.min(1, height / Math.max(body.scrollHeight, 1), width / Math.max(body.scrollWidth, 1));
  if (scale < 1) body.style.setProperty("--molat-fit", String(scale));
}

export function clampIndex(index: number, length: number): number {
  return Math.max(0, Math.min(index, length - 1));
}

/** Reads a `notes-type` attribute: the top-level block type that holds speaker notes, default "notes". */
export function notesType(element: Element): string {
  return element.getAttribute("notes-type") || "notes";
}

/** Reads a `heading-level` attribute: 1 to 6, else 1. */
export function headingLevel(element: Element): number {
  const level = Number(element.getAttribute("heading-level") ?? 1);
  return Number.isInteger(level) && level >= 1 && level <= 6 ? level : 1;
}
