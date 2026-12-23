// @vitest-environment happy-dom
// Columns on screen: how they are drawn, and where Up and Down go from a column's edge.
import type { Block } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { renderReadOnly } from "../src/index.ts";
import { columnToward, type ShownColumn } from "../src/columns.ts";

const p = (id: string): Block => ({ id, type: "paragraph", content: [{ text: id }] });
const column = (id: string, ...children: Block[]): Block => ({ id, type: "layout_column", children });

afterEach(() => document.body.replaceChildren());

it("draws each column in one element the stylesheet can measure, and keeps the elements when one is added", () => {
  const el = document.createElement("div");
  document.body.append(el);
  const view = renderReadOnly(el);
  const layout = (...children: Block[]): Block[] => [{ id: "l", type: "column_layout", children }];
  const [a, b, c] = [column("a", p("one")), column("b", p("two")), column("c", p("three"))];
  view.update(layout(a, b));
  const shown = () => [...el.querySelectorAll<HTMLElement>('[data-type="column_layout"] > div > [data-type="layout_column"]')];
  expect(shown().map((dom) => dom.textContent)).toEqual(["one", "two"]);
  const before = shown();
  view.update(layout(a, b, c));
  expect(shown().slice(0, 2)).toEqual(before);
  expect(shown()).toHaveLength(3);
});

describe("columnToward", () => {
  const at = (id: string, x: number, y: number, height = 50): ShownColumn => ({ block: column(id), rect: { x, y, width: 100, height } });
  const to = (columns: ShownColumn[], from: number, isUp: boolean, x = 10) => columnToward(columns, columns[from]!, isUp, x)?.block.id ?? null;

  it("is none while the columns stand side by side", () => {
    const row = [at("a", 0, 0), at("b", 120, 0), at("c", 240, 0)];
    for (const isUp of [true, false]) expect(to(row, 1, isUp, 130)).toBe(null);
  });

  it("is the next one while they are stacked, however tall each is", () => {
    const stack = [at("a", 0, 0, 80), at("b", 0, 90, 20), at("c", 0, 120, 40)];
    expect([to(stack, 0, false), to(stack, 1, false), to(stack, 2, false)]).toEqual(["b", "c", null]);
    expect([to(stack, 0, true), to(stack, 1, true), to(stack, 2, true)]).toEqual([null, "a", "b"]);
  });

  it("is the one under the caret in rows of two", () => {
    const rows = [at("a", 0, 0), at("b", 120, 0), at("c", 0, 60), at("d", 120, 60)];
    expect([to(rows, 0, false, 10), to(rows, 1, false, 130), to(rows, 2, true, 10), to(rows, 3, true, 130)]).toEqual(["c", "d", "a", "b"]);
  });
});
