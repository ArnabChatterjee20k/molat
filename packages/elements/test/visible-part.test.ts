// @vitest-environment happy-dom
import { afterEach, describe, expect, test } from "vitest";
import { visiblePart } from "../src/visible-part.ts";

interface Box {
  /** left, top, right, bottom */
  readonly at: readonly [number, number, number, number];
  readonly style?: string;
}

/** Nests a box in the ones before it, outermost first, and returns the innermost. happy-dom lays nothing out, so each says where it is, and it needs overflow in two parts. */
function nest(...boxes: readonly Box[]): HTMLElement {
  let parent: HTMLElement = document.body;
  for (const { at, style } of boxes) {
    const element = document.createElement("div");
    element.style.cssText = style ?? "";
    place(element, at);
    parent.append(element);
    parent = element;
  }
  return parent;
}

function place(element: Element, [left, top, right, bottom]: Box["at"]): void {
  element.getBoundingClientRect = () => new DOMRect(left, top, right - left, bottom - top);
}

const edges = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });
const table: Box = { at: [100, 100, 500, 300] };

afterEach(() => {
  document.body.innerHTML = "";
});

describe("visiblePart", () => {
  test("is the whole element when nothing cuts it", () => {
    expect(visiblePart(nest({ at: [0, 0, 50, 50] }, table))).toEqual(edges(100, 100, 500, 300));
  });

  test("ends at the window's edges", () => {
    expect(visiblePart(nest({ at: [-50, -20, window.innerWidth + 10, window.innerHeight + 10] }))).toEqual(edges(0, 0, window.innerWidth, window.innerHeight));
  });

  test("ends at each scrolling or clipping box around it, sideways too", () => {
    expect(visiblePart(nest({ at: [0, 0, 400, 600], style: "overflow-x: hidden; overflow-y: hidden" }, { at: [150, 0, 700, 250], style: "overflow-x: auto; overflow-y: auto" }, table))).toEqual(edges(150, 100, 400, 250));
    expect(visiblePart(nest({ at: [0, 0, 400, 200], style: "overflow-x: clip; overflow-y: visible" }, table))).toEqual(edges(100, 100, 400, 200));
  });

  test("is null when it is scrolled out of view", () => {
    expect(visiblePart(nest({ at: [0, 300, 600, 600], style: "overflow-x: auto; overflow-y: auto" }, table))).toBeNull();
    expect(visiblePart(nest({ at: [500, 0, 600, 600], style: "overflow-x: auto; overflow-y: auto" }, table))).toBeNull();
  });

  test("isn't cut by a box with display: contents, which has no size", () => {
    expect(visiblePart(nest({ at: [0, 0, 0, 0], style: "overflow-x: hidden; overflow-y: hidden; display: contents" }, table))).toEqual(edges(100, 100, 500, 300));
  });

  test("isn't cut by the boxes around a fixed one, only by the fixed one itself", () => {
    const card: Box = { at: [0, 0, 200, 120], style: "overflow-x: hidden; overflow-y: hidden" };
    expect(visiblePart(nest(card, { at: [0, 0, 1000, 700], style: "position: fixed" }, table))).toEqual(edges(100, 100, 500, 300));
    expect(visiblePart(nest(card, { at: [0, 0, 450, 700], style: "position: fixed; overflow-x: auto; overflow-y: auto" }, table))).toEqual(edges(100, 100, 450, 300));
  });

  test("position: fixed on a box with display: contents counts for nothing", () => {
    expect(visiblePart(nest({ at: [0, 0, 200, 600], style: "overflow-x: hidden; overflow-y: hidden" }, { at: [0, 0, 0, 0], style: "position: fixed; display: contents" }, table))).toEqual(edges(100, 100, 200, 300));
  });

  test("is cut by what is around a shadow root", () => {
    const host = nest({ at: [0, 0, 300, 600], style: "overflow-x: hidden; overflow-y: hidden" }, { at: [0, 0, 600, 600] });
    const inner = document.createElement("div");
    place(inner, table.at);
    host.attachShadow({ mode: "open" }).append(inner);
    expect(visiblePart(inner)).toEqual(edges(100, 100, 300, 300));
  });
});
