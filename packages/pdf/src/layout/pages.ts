// Splitting the column of fragments into pages.
import type { Fragment } from "./blocks.ts";

/** A fragment on a page: `top` is its distance below the top of the text area, after `space` above it. */
export interface PlacedFragment {
  readonly fragment: Fragment;
  readonly top: number;
  readonly space: number;
}

/**
 * Fills pages top to bottom. When a fragment doesn't fit, the page breaks before the nearest earlier fragment that may
 * start a page (see `keepWithPrevious`), so widows, orphans and lone headings move to the next page together.
 * If no such fragment is on the page, the page breaks right before the one that doesn't fit.
 */
export function paginate(fragments: readonly Fragment[], height: number): PlacedFragment[][] {
  const pages: PlacedFragment[][] = [];
  let pageStart = 0;
  let used = repeatedHeightAt(fragments, 0);
  let index = 0;
  while (index < fragments.length) {
    const fragment = fragments[index]!;
    const space = index === pageStart ? 0 : fragment.spaceBefore;
    if (index === pageStart || used + space + fragment.height <= height + 0.001) {
      used += space + fragment.height;
      index++;
      continue;
    }
    let breakAt = index;
    while (breakAt > pageStart && fragments[breakAt]!.keepWithPrevious) breakAt--;
    if (breakAt === pageStart) breakAt = index;
    pages.push(place(fragments, pageStart, breakAt));
    pageStart = breakAt;
    used = repeatedHeightAt(fragments, breakAt);
    index = breakAt;
  }
  if (index > pageStart || pages.length === 0) pages.push(place(fragments, pageStart, index));
  return pages;
}

/** Height of the header rows a page starting at this fragment repeats above it; zero when it repeats none. */
function repeatedHeightAt(fragments: readonly Fragment[], index: number): number {
  return fragments[index]?.repeatedHeader?.height ?? 0;
}

function place(fragments: readonly Fragment[], start: number, end: number): PlacedFragment[] {
  const placed: PlacedFragment[] = [];
  let top = 0;
  // A table's body that continues on this page starts with a copy of its header rows.
  for (const header of fragments[start]?.repeatedHeader?.fragments ?? []) {
    placed.push({ fragment: header, top, space: 0 });
    top += header.height;
  }
  for (let i = start; i < end; i++) {
    const fragment = fragments[i]!;
    const space = i === start ? 0 : fragment.spaceBefore;
    top += space;
    placed.push({ fragment, top, space });
    top += fragment.height;
  }
  return placed;
}
