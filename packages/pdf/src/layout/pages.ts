// Splitting the column of fragments into pages.
import { tallRowFragments, type Fragment } from "./blocks.ts";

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
 * Table rows taller than a page start in what is left of the page and go on over the next ones.
 */
export function paginate(input: readonly Fragment[], height: number): PlacedFragment[][] {
  const pages: PlacedFragment[][] = [];
  // Fragments move here one at a time, so tall rows can be replaced by their pieces; tall rows are always the last one.
  const fragments: Fragment[] = [];
  let taken = 0;
  let pageStart = 0;
  let used = 0;
  let index = 0;
  while (index < fragments.length || taken < input.length) {
    if (index === fragments.length) fragments.push(input[taken++]!);
    const fragment = fragments[index]!;
    const isPageStart = index === pageStart;
    if (isPageStart) used = repeatedHeightAt(fragments, index);
    const space = isPageStart ? 0 : fragment.spaceBefore;
    if (fragment.tallRows) {
      const rest = height - used - space;
      const later = height - repeatedHeightAt(fragments, index);
      // Rows that fit what is left come back as one piece. Rows that fit a page, but not here, move to the next one whole.
      const pieces = isPageStart || fragment.height <= rest + 0.001 || fragment.height > later + 0.001 ? tallRowFragments(fragment, rest, later, isPageStart) : null;
      if (pieces) {
        fragments.pop();
        for (const piece of pieces) fragments.push(piece);
        continue;
      }
    } else if (isPageStart || used + space + fragment.height <= height + 0.001) {
      used += space + fragment.height;
      index++;
      continue;
    }
    let breakAt = index;
    while (breakAt > pageStart && fragments[breakAt]!.keepWithPrevious) breakAt--;
    if (breakAt === pageStart) breakAt = index;
    pages.push(place(fragments, pageStart, breakAt));
    pageStart = breakAt;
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
