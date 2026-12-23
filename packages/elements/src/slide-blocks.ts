import { chartBlock, resolveChartSources } from "@molat/charts";
import type { Block, BlockDefinition, Doc } from "@molat/engine";
import { renderReadOnly, type ReadOnlyBlocks, type ReadOnlyBlocksOptions } from "@molat/view";

/** The blocks of one slide (or its notes) on screen. */
export interface SlideBlocks {
  /** Draws `blocks`, a part of `doc`. A chart that follows a table shows the table as it is in `doc`. */
  update(blocks: readonly Block[], doc: Doc): void;
  /** Draws the same blocks again with other custom blocks. */
  setCustomBlocks(customBlocks: readonly BlockDefinition[]): void;
  /** Draws the charts for a light or a dark slide. */
  setTheme(theme: string | null): void;
}

/** Draws slides into `container` with the editor's renderers. Charts are always drawn; other custom blocks when given. */
export function slideBlocks(container: HTMLElement, options: ReadOnlyBlocksOptions & { readonly theme: string | null }): SlideBlocks {
  const { theme: firstTheme, customBlocks: firstCustomBlocks = [], ...renderers } = options;
  const rendererFor = (customBlocks: readonly BlockDefinition[]): ReadOnlyBlocks => renderReadOnly(container, { ...renderers, customBlocks: [chartBlock, ...customBlocks] });
  let rendered = rendererFor(firstCustomBlocks);
  let theme = firstTheme;
  let shown: readonly Block[] = [];

  function themeCharts(): void {
    for (const chart of container.querySelectorAll("molat-chart")) {
      const wanted = theme === "dark" ? "dark" : "light";
      if (chart.getAttribute("theme") !== wanted) chart.setAttribute("theme", wanted);
    }
  }

  function draw(): void {
    const { activeElement } = container.ownerDocument;
    const hadFocus = activeElement !== null && container.contains(activeElement);
    rendered.update(shown);
    themeCharts();
    // A link or a chart that had focus went with its slide: the keys go back to the deck.
    if (hadFocus && !container.contains(activeElement)) container.closest<HTMLElement>("[tabindex]")?.focus({ preventScroll: true });
  }

  // A click on a chart moves the deck, as elsewhere on the slide, so the chart doesn't take the arrow keys. Tab still reaches it.
  container.addEventListener("mousedown", (event) => {
    if ((event.target as Element | null)?.closest?.("molat-chart")) event.preventDefault();
  });

  return {
    update(blocks, doc) {
      shown = resolveChartSources({ blocks }, { tablesFrom: doc }).blocks;
      draw();
    },
    setCustomBlocks(customBlocks) {
      rendered.clear();
      rendered = rendererFor(customBlocks);
      draw();
    },
    setTheme(next) {
      theme = next;
      themeCharts();
    },
  };
}
