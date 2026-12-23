import { withContentsWritten, withSuggestionsResolved, type Doc } from "@molat/engine";
import { toSlides, type Slide } from "@molat/present";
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

/** Halvings of the range the scale is in: each lays the slide out again and brings the scale closer to the largest that fits. */
const SCALE_STEPS = 5;

/**
 * Makes a slide's content fit its 16:9 frame: first its charts give up height, then everything is scaled down (`transform`).
 * Scaled content is laid out wider by as much, so its lines still run across the whole slide.
 */
export function fitSlide(slide: HTMLElement, body: HTMLElement): void {
  body.style.removeProperty("--molat-fit");
  body.style.removeProperty("width");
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
  const fitting = () => Math.min(1, height / Math.max(body.scrollHeight, 1), width / Math.max(body.scrollWidth, 1));
  let scale = fitting();
  // Closer than this the difference is less than a pixel.
  if (scale > 0.999) return;
  // A picture alone on its slide has no lines to break again.
  if (!slide.classList.contains("molat-slide-media")) {
    const fitsAt = (candidate: number) => {
      body.style.width = `${width / candidate}px`;
      return body.scrollHeight * candidate <= height && body.scrollWidth * candidate <= width + 1;
    };
    let tooLarge = 1;
    for (let step = 0; step < SCALE_STEPS; step++) {
      const middle = (scale + tooLarge) / 2;
      if (fitsAt(middle)) scale = middle;
      else tooLarge = middle;
    }
    body.style.width = `${width / scale}px`;
    for (const chart of charts) if (chart.frame) chart.frame = { width: chart.clientWidth, height: chart.frame.height };
    // Pictures and charts can grow with the width.
    scale = Math.min(scale, height / Math.max(body.scrollHeight, 1));
  }
  body.style.setProperty("--molat-fit", String(scale));
}

export function clampIndex(index: number, length: number): number {
  return Math.max(0, Math.min(index, length - 1));
}

/** Splits a document into slides as the element's `heading-level` (1 to 6; anything else leaves the level to the document) and `notes-type` say. */
export function slidesFor(element: Element, doc: Doc): Slide[] {
  const level = Number(element.getAttribute("heading-level"));
  const isLevel = Number.isInteger(level) && level >= 1 && level <= 6;
  return toSlides(withContentsWritten(withSuggestionsResolved(doc, "original")), { ...(isLevel ? { headingLevel: level } : {}), notesType: element.getAttribute("notes-type") || "notes" });
}

/** The index of the slide with this id, or of the one that holds the block since the split changed; -1 without either. */
export function indexOfSlide(slides: readonly Slide[], id: string): number {
  return slides.findIndex((slide) => slide.blockIds.includes(id));
}
