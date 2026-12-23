// Scrolling to the caret after what a person typed or did with a key, as text fields do.

/** A stretch of the viewport, from one edge to the other. */
interface Stretch {
  readonly from: number;
  readonly to: number;
}

type Box = Pick<DOMRect, "top" | "bottom" | "left" | "right">;

/** How far from the edge a caret that was out of sight ends up, in pixels. */
const MARGIN = 24;

/**
 * Scrolls every scrolling box around `inside`, and the window, just far enough to show what `boxNow` measures; a
 * caret that was far away goes to the middle. Nothing moves when it is in sight. Keeps clear of the `scroll-padding`
 * of a box, which is how a page says that a bar covers its edge.
 */
export function keepInSight(inside: Element, boxNow: () => Box | null): void {
  const doc = inside.ownerDocument;
  const view = doc.defaultView;
  const page = doc.scrollingElement;
  let target = boxNow();
  if (!view || !target) return;
  for (let node: Node | null = inside; node; node = node.parentNode ?? (node as ShadowRoot).host ?? null) {
    if (node.nodeType !== 1 || node === page || node === doc.body) continue;
    const box = node as Element;
    const canScrollDown = box.scrollHeight > box.clientHeight;
    const canScrollAcross = box.scrollWidth > box.clientWidth;
    if (!canScrollDown && !canScrollAcross) continue;
    const style = view.getComputedStyle(box);
    const edge = box.getBoundingClientRect();
    const top = edge.top + box.clientTop;
    const left = edge.left + box.clientLeft;
    const down = canScrollDown && scrolls(style.overflowY) ? distanceInto(vertical(target), { from: top + pixels(style.scrollPaddingTop), to: top + box.clientHeight - pixels(style.scrollPaddingBottom) }) : 0;
    const across = canScrollAcross && scrolls(style.overflowX) ? distanceInto(horizontal(target), { from: left, to: left + box.clientWidth }) : 0;
    if (down === 0 && across === 0) continue;
    box.scrollBy({ top: down, left: across, behavior: "instant" });
    target = boxNow() ?? target;
  }
  // A phone's keyboard covers part of the window: what is left of it is the visual viewport.
  const seen = view.visualViewport;
  const top = seen?.offsetTop ?? 0;
  const left = seen?.offsetLeft ?? 0;
  const style = page && view.getComputedStyle(page);
  const down = distanceInto(vertical(target), { from: top + pixels(style?.scrollPaddingTop), to: top + (seen?.height ?? view.innerHeight) - pixels(style?.scrollPaddingBottom) });
  const across = distanceInto(horizontal(target), { from: left, to: left + (seen?.width ?? view.innerWidth) });
  if (down !== 0 || across !== 0) view.scrollBy({ top: down, left: across, behavior: "instant" });
}

/** Whether some of `target` is in the window, and in every box around `inside` that scrolls up and down. */
export function isPartlyInSight(inside: Element, target: Box): boolean {
  const doc = inside.ownerDocument;
  const view = doc.defaultView;
  if (!view) return false;
  const isWithin = (from: number, size: number): boolean => target.bottom > from && target.top < from + size;
  for (let node: Node | null = inside; node; node = node.parentNode ?? (node as ShadowRoot).host ?? null) {
    if (node.nodeType !== 1 || node === doc.scrollingElement || node === doc.body) continue;
    const box = node as Element;
    if (box.scrollHeight <= box.clientHeight || !scrolls(view.getComputedStyle(box).overflowY)) continue;
    if (!isWithin(box.getBoundingClientRect().top + box.clientTop, box.clientHeight)) return false;
  }
  const seen = view.visualViewport;
  return isWithin(seen?.offsetTop ?? 0, seen?.height ?? view.innerHeight);
}

const vertical = ({ top, bottom }: Box): Stretch => ({ from: top, to: bottom });
const horizontal = ({ left, right }: Box): Stretch => ({ from: left, to: right });

function scrolls(overflow: string): boolean {
  return overflow === "auto" || overflow === "scroll";
}

function pixels(length: string | undefined): number {
  return length?.endsWith("px") ? Number.parseFloat(length) : 0;
}

/** How far to scroll so that `target` is within `seen`; 0 when it is, or when it is larger and fills it. */
export function distanceInto(target: Stretch, seen: Stretch): number {
  const size = seen.to - seen.from;
  const isTooLarge = target.to - target.from > size;
  if (size <= 0 || (target.from >= seen.from && target.to <= seen.to) || (isTooLarge && target.from < seen.to && target.to > seen.from)) return 0;
  if (isTooLarge) return target.from - seen.from;
  const isBefore = target.from < seen.from;
  const isFar = isBefore ? target.to < seen.from - size / 4 : target.from > seen.to + size / 4;
  if (isFar) return (target.from + target.to) / 2 - (seen.from + seen.to) / 2;
  const margin = Math.min(MARGIN, (size - (target.to - target.from)) / 2);
  return isBefore ? target.from - seen.from - margin : target.to - seen.to + margin;
}
