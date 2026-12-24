// How much of an element shows: what the window and the scrolling boxes around it leave of it.

interface Edges {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** The part of `element` on screen, in window coordinates, or null when it is scrolled out of view. */
export function visiblePart(element: Element): Edges | null {
  const win = element.ownerDocument.defaultView;
  let { left, top, right, bottom }: Edges = element.getBoundingClientRect();
  if (!win) return { left, top, right, bottom };
  const cut = (edges: Edges): void => {
    [left, top] = [Math.max(left, edges.left), Math.max(top, edges.top)];
    [right, bottom] = [Math.min(right, edges.right), Math.min(bottom, edges.bottom)];
  };
  // What the page keeps free at its top is covered, by a toolbar that stays there for one.
  const covered = Number.parseFloat(win.getComputedStyle(element.ownerDocument.documentElement).scrollPaddingTop) || 0;
  cut({ left: 0, top: covered, right: win.innerWidth, bottom: win.innerHeight });
  for (let box = parentOf(element); box; box = parentOf(box)) {
    // The page's own scrolling is the window's.
    if (box === box.ownerDocument.body || box === box.ownerDocument.documentElement) break;
    const { display, position, overflowX, overflowY } = win.getComputedStyle(box);
    // Has no box of its own, so it neither cuts nor is fixed.
    if (display === "contents") continue;
    // Either one that isn't visible makes the box cut both ways.
    if (![overflowX, overflowY].every((overflow) => overflow === "visible" || overflow === "")) cut(box.getBoundingClientRect());
    // Placed in the window, such as a full-screen editor: the boxes around it don't cut it.
    if (position === "fixed") break;
  }
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

/** The parent, through a shadow root to its host. */
function parentOf(element: Element): Element | null {
  const parent = element.parentNode;
  if (parent && "host" in parent) return (parent as ShadowRoot).host;
  return element.parentElement;
}
