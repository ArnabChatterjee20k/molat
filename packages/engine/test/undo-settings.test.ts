import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { applyTransaction, createSchema, createState, defaultSchemaSpec } from "../src/index.ts";
import type { Actor, Attrs, AttrSpec, Block, EditorState, Operation, Result } from "../src/index.ts";
import { replay } from "../src/commands.ts";

// Taking back a change to a block's settings leaves those that someone changed since (#1147).

const ana: Actor = { kind: "user", id: "ana" };
const ben: Actor = { kind: "user", id: "ben" };

const image = (attrs: Attrs = {}): Block => ({ id: "b", type: "image", attrs: { src: "a.png", ...attrs } });
const text = (type: string, attrs?: Attrs): Block => ({ id: "b", type, content: [{ text: "words" }], ...(attrs ? { attrs } : {}) });

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

let time = 0;
const open = (block: Block): EditorState => createState({ doc: { blocks: [block, { id: "z", type: "paragraph", content: [{ text: "end" }] }] } });
const blockIn = (state: EditorState): Block => state.doc.blocks.find(({ id }) => id === "b")!;
const settingsOf = (state: EditorState): Record<string, unknown> => ({ type: blockIn(state).type, ...blockIn(state).attrs });
const edit = (state: EditorState, actor: Actor, ops: readonly Operation[], by: "hand" | "remote" | "editor" = "hand"): EditorState =>
  must(applyTransaction(state, { ops, actor, ...(by === "hand" ? {} : { addToHistory: false }) }, { time: (time += 5000), ...(by === "remote" ? { origin: "remote" } : {}) })).state;
/** Changes some of the block's attrs, and its type when given. Null takes an attr away. */
const setOp = (state: EditorState, attrs: Attrs, blockType?: string): Operation => ({
  type: "set_block",
  blockId: "b",
  ...(blockType ? { blockType } : {}),
  attrs: Object.fromEntries(Object.entries({ ...(blockType ? {} : blockIn(state).attrs), ...attrs }).filter(([, value]) => value !== null)),
});
const set = (state: EditorState, actor: Actor, attrs: Attrs, blockType?: string, by?: "hand" | "remote" | "editor") => edit(state, actor, [setOp(state, attrs, blockType)], by);

describe.each(["auto", "mapped", "shortened"] as const)("undoing a change to a block's settings (%s)", (path) => {
  const take = (state: EditorState, mode: "undo" | "redo" = "undo", actor = ana): EditorState => must(replay(state, actor, mode, { time: (time += 5000) }, path)).state;

  it.each([["here", "hand"], ["from elsewhere", "remote"]] as const)("keeps a caption written since %s, and redo gives the size back", (_, by) => {
    let state = set(open(image({ width: 100, height: 50 })), ana, { width: 200, height: 100 });
    state = set(state, ben, { caption: "Us" }, undefined, by);
    state = take(state);
    expect(settingsOf(state)).toEqual({ type: "image", src: "a.png", width: 100, height: 50, caption: "Us" });
    state = take(state, "redo");
    expect(settingsOf(state)).toEqual({ type: "image", src: "a.png", width: 200, height: 100, caption: "Us" });
    expect(settingsOf(take(state))).toEqual({ type: "image", src: "a.png", width: 100, height: 50, caption: "Us" });
  });

  it("keeps a caption written after the undo when redoing", () => {
    let state = take(set(open(image({ width: 100 })), ana, { width: 200 }));
    state = take(set(state, ben, { caption: "Us" }), "redo");
    expect(settingsOf(state)).toEqual({ type: "image", src: "a.png", width: 200, caption: "Us" });
  });

  it("keeps a setting someone else changed again, or took away", () => {
    const changed = set(open(image({ align: "left" })), ana, { align: "right", alt: "A dog" });
    expect(settingsOf(take(set(changed, ben, { align: "center" })))).toEqual({ type: "image", src: "a.png", align: "center" });
    const without = take(set(changed, ben, { align: null }));
    expect(settingsOf(without)).toEqual({ type: "image", src: "a.png" });
    expect(settingsOf(take(without, "redo"))).toEqual({ type: "image", src: "a.png", alt: "A dog" });
  });

  it("puts a picture's width and height back only together", () => {
    const state = set(open(image({ width: 100, height: 50 })), ana, { width: 200, height: 100, alt: "A dog" });
    expect(settingsOf(take(set(state, ben, { height: 300 })))).toEqual({ type: "image", src: "a.png", width: 200, height: 300 });
  });

  it("puts nothing of the old picture on one that someone else chose since", () => {
    let state = set(open(image({ alt: "A dog", width: 100 })), ana, { src: "b.png", alt: "A cat" });
    state = take(set(state, ben, { src: "c.png" }));
    expect(settingsOf(state)).toEqual({ type: "image", src: "c.png", alt: "A cat", width: 100 });
    expect(settingsOf(take(state, "redo"))).toEqual({ type: "image", src: "c.png", alt: "A cat", width: 100 });
  });

  it("brings a picture back in its own size, whoever sized the other one since", () => {
    const start = open(image({ width: 320, height: 180 }));
    const replaced = set(start, ana, { src: "b.png", height: null });
    // The editor gives a picture its height once it loads.
    const loaded = set(replaced, ana, { height: 400 }, undefined, "editor");
    for (const state of [loaded, set(replaced, ben, { height: 400 }, undefined, "remote"), set(loaded, ben, { width: 160, height: 200 })]) {
      const back = take(set(state, ben, { caption: "Us" }));
      expect(settingsOf(back)).toEqual({ type: "image", src: "a.png", width: 320, height: 180, caption: "Us" });
      expect(settingsOf(take(back, "redo"))).toMatchObject({ src: "b.png", caption: "Us" });
    }
  });

  it("brings a file back with its own name and size", () => {
    let state = set(open({ id: "b", type: "file_download", attrs: { src: "a.pdf", name: "A", size: 1 } }), ana, { src: "b.pdf", name: null, size: null });
    state = take(set(state, ben, { name: "B", size: 2, caption: "Us" }));
    expect(settingsOf(state)).toEqual({ type: "file_download", src: "a.pdf", name: "A", size: 1, caption: "Us" });
  });

  describe("a chart's data and the layout made for it", () => {
    const chart = (x: string, csv: string, more: Attrs = {}): Attrs => ({ spec: { type: "bar", x }, csv, ...more });
    const openChart = (attrs: Attrs) => {
      const names = { spec: {}, csv: {}, source: { default: null }, file: { default: null }, note: { default: null } };
      const schema = createSchema({ ...defaultSchemaSpec, blocks: { ...defaultSchemaSpec.blocks, chart: { kind: "atom", attrs: names } }, topLevel: [...defaultSchemaSpec.topLevel, "chart"] });
      return createState({ doc: { blocks: [{ id: "b", type: "chart", attrs }] }, schema });
    };
    const first = chart("Region", "Region,Sales");
    const second = chart("Month", "Month,Sales");

    it.each([
      ["corrects the data", { csv: "Month,Sales 2" }],
      ["changes the layout", { spec: { type: "line", x: "Month" } }],
      ["gives it a file", { csv: "", file: "b.csv" }],
    ])("stay together when someone %s", (_, attrs) => {
      const state = set(set(openChart(first), ana, { ...second, note: "Ana" }), ben, attrs);
      const left = take(state);
      expect(settingsOf(left)).toEqual({ type: "chart", ...second, ...attrs });
      expect(settingsOf(take(left, "redo"))).toEqual({ type: "chart", ...second, ...attrs, note: "Ana" });
    });

    it("go back together when someone only changed something else", () => {
      const state = take(set(set(openChart(first), ana, second), ben, { note: "Ben" }));
      expect(settingsOf(state)).toEqual({ type: "chart", ...first, note: "Ben" });
      expect(settingsOf(take(state, "redo"))).toEqual({ type: "chart", ...second, note: "Ben" });
    });

    it("go back with the address it follows, whatever data came from the other one since", () => {
      const state = set(openChart(chart("a", "old", { source: "one" })), ana, { source: "two" });
      const refreshed = set(set(state, ben, { csv: "new" }, undefined, "remote"), ben, { csv: "newer" }, undefined, "remote");
      expect(settingsOf(take(refreshed))).toEqual({ type: "chart", ...chart("a", "old", { source: "one" }) });
      // Someone who gives it their own data stops it from following.
      const unlinked = set(refreshed, ben, { csv: "own", source: null }, undefined, "remote");
      expect(settingsOf(take(unlinked))).toEqual({ type: "chart", ...chart("a", "own") });
    });
  });

  it("doesn't take what the editor sets by itself for someone's later change", () => {
    const system: Actor = { kind: "system", id: "chart-source" };
    for (const actor of [ana, system]) {
      const state = set(set(open(image({ alt: "one" })), ana, { alt: "two" }), actor, { alt: "three" }, undefined, "editor");
      expect(settingsOf(take(state))).toEqual({ type: "image", src: "a.png", alt: "one" });
    }
    const typed = set(set(open(text("heading", { level: 1 })), ana, { level: 2 }), ana, {}, "paragraph", "editor");
    expect(settingsOf(take(typed))).toEqual({ type: "heading", level: 1 });
  });

  it("leaves the type someone else gave the block when the step only changed a setting", () => {
    const state = set(open(text("heading", { level: 1 })), ana, { level: 3 });
    expect(settingsOf(take(set(state, ben, {}, "paragraph")))).toEqual({ type: "paragraph" });
    expect(settingsOf(take(set(state, ben, { language: "ts" }, "code_block")))).toEqual({ type: "code_block", language: "ts" });
  });

  it("puts the type back with the settings that type has", () => {
    const state = set(open(text("paragraph")), ana, { level: 2 }, "heading");
    expect(settingsOf(take(set(state, ben, { level: 3 })))).toEqual({ type: "paragraph" });
    let video = set(open({ id: "b", type: "video_player", attrs: { src: "a.mp4" } }), ana, { src: "a.mp4", size: 5 }, "file_download");
    video = set(video, ben, { caption: "Us", size: 6 });
    expect(settingsOf(take(video))).toEqual({ type: "video_player", src: "a.mp4", caption: "Us" });
  });

  it("takes a change back that someone else changed and then undid", () => {
    const start = set(open(image({ align: "left" })), ana, { align: "right" });
    const here = take(set(start, ben, { align: "center" }), "undo", ben);
    expect(settingsOf(take(here)).align).toBe("left");
    // From elsewhere, the undo doesn't say that it is one.
    const elsewhere = set(set(start, ben, { align: "center" }, undefined, "remote"), ben, { align: "right" }, undefined, "remote");
    expect(settingsOf(take(elsewhere)).align).toBe("left");
  });

  it("leaves what someone else set, in the steps before as well", () => {
    let state = set(set(open(image({ width: 100 })), ana, { width: 200 }), ana, { width: 300 });
    state = set(state, ben, { width: 200 }, undefined, "remote");
    state = take(state);
    expect(settingsOf(state).width).toBe(200);
    state = take(state);
    expect(settingsOf(state).width).toBe(200);
    state = take(take(state, "redo"), "redo");
    expect(settingsOf(state).width).toBe(200);
  });

  it("leaves it in a step with several changes and text", () => {
    let state = open(text("code_block", { language: "js" }));
    state = edit(state, ana, [setOp(state, { language: "ts" }), { type: "insert_inline", blockId: "b", offset: 5, inlines: [{ text: "!" }] }, setOp(state, { language: "go" })]);
    state = take(set(state, ben, { language: "ts" }));
    expect(blockIn(state)).toEqual(text("code_block", { language: "ts" }));
  });

  it("reads names such as constructor as any other", () => {
    const attrs = { constructor: { default: null }, toString: { default: null } } as unknown as Record<string, AttrSpec>;
    const schema = createSchema({ ...defaultSchemaSpec, blocks: { ...defaultSchemaSpec.blocks, horizontal_rule: { kind: "atom", attrs } } });
    let state = createState({ doc: { blocks: [{ id: "b", type: "horizontal_rule" }] }, schema });
    state = set(state, ana, { constructor: 1, toString: 1 } as unknown as Attrs);
    expect(settingsOf(take(set(state, ben, { constructor: 2 } as unknown as Attrs)))).toEqual({ type: "horizontal_rule", constructor: 2 });
  });
});

it("undoes in time linear in the changes since", () => {
  let state = set(open(image({ width: 100 })), ana, { width: 200 });
  for (let i = 0; i < 20; i++) state = edit(state, ben, Array.from({ length: 1000 }, (_, n): Operation => ({ type: "set_block", blockId: "b", attrs: { src: "a.png", width: 200, caption: `${i} ${n}` } })), "remote");
  expect(timeFastest(() => settingsOf(must(replay(state, ana, "undo", { time })).state)).ms).toBeLessThan(timeBudgetMs());
  expect(settingsOf(must(replay(state, ana, "undo", { time })).state)).toEqual({ type: "image", src: "a.png", width: 100, caption: "19 999" });
});

it("undoes in time linear in the changes since on a block with thousands of settings", () => {
  const attrs = (n: number): Attrs => ({ src: "a.png", width: 200, ...Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`s${i}`, i === n % 1500 ? n : i])) });
  const schema = createSchema({ ...defaultSchemaSpec, blocks: { ...defaultSchemaSpec.blocks, image: { ...defaultSchemaSpec.blocks.image!, attrs: Object.fromEntries(Object.keys(attrs(0)).map((name) => [name, { default: null }])) } } });
  let state = createState({ doc: { blocks: [{ id: "b", type: "image", attrs: { ...attrs(0), width: 100 } }] }, schema });
  state = edit(state, ana, [{ type: "set_block", blockId: "b", attrs: attrs(0) }]);
  state = edit(state, ben, Array.from({ length: 1500 }, (_, n): Operation => ({ type: "set_block", blockId: "b", attrs: attrs(n + 5000) })), "remote");
  const { ms, value } = timeFastest(() => settingsOf(must(replay(state, ana, "undo", { time })).state));
  expect(ms).toBeLessThan(timeBudgetMs() / 5);
  expect(value).toEqual({ type: "image", ...attrs(6499), width: 100 });
});

it("only ever puts back what the step changed and nobody changed since (property)", () => {
  const names = ["align", "alt", "caption"];
  const act = fc.record({ who: fc.constantFrom(ana, ben), what: fc.constantFrom("set", "set", "set", "undo", "undo", "redo"), values: fc.uniqueArray(fc.tuple(fc.constantFrom(...names), fc.constantFrom(null, "left", "right", "center")), { selector: ([name]) => name, minLength: 1, maxLength: 3 }) });
  fc.assert(
    fc.property(fc.array(act, { minLength: 2, maxLength: 25 }), (acts) => {
      interface Write { readonly change: number; readonly value: unknown }
      // What each setting was given and still holds, oldest first, with the change that gave it.
      const writes = new Map<string, Write[]>(names.map((name) => [name, []]));
      const stacks = { ana: { undo: [] as number[], redo: [] as number[] }, ben: { undo: [] as number[], redo: [] as number[] } };
      const wanted = new Map<number, ReadonlyMap<string, unknown>>();
      const takenAway = new Map<number, Record<string, unknown>>();
      let state = open(image());
      let count = 0;
      for (const { who, what, values } of acts) {
        const own = stacks[who.id as "ana" | "ben"];
        const before = settingsOf(state);
        if (what === "set") {
          const changing = values.filter(([name, value]) => (before[name] ?? null) !== value);
          if (changing.length === 0) continue;
          state = set(state, who, Object.fromEntries(changing));
          count++;
          wanted.set(count, new Map(changing));
          for (const [name, value] of changing) writes.get(name)!.push({ change: count, value });
          own.undo.push(count);
          own.redo = [];
          continue;
        }
        const mode = what as "undo" | "redo";
        const step = own[mode].pop();
        const results = (["auto", "mapped", "shortened"] as const).map((path) => replay(state, who, mode, { time: (time += 5000) }, path));
        for (const result of results) expect(result.ok).toBe(step !== undefined);
        if (step === undefined) continue;
        for (const result of results) expect(settingsOf(must(result).state)).toEqual(settingsOf(must(results[0]!).state));
        state = must(results[0]!).state;
        own[mode === "undo" ? "redo" : "undo"].push(step);
        const after = settingsOf(state);
        if (mode === "undo") takenAway.set(step, before);
        for (const name of names) {
          const list = writes.get(name)!;
          const isLast = list.at(-1)?.change === step;
          if (mode === "undo") writes.set(name, list.filter(({ change }) => change !== step));
          if (mode === "undo" ? !isLast : !wanted.get(step)!.has(name)) expect(after[name], name).toEqual(before[name]);
          if (mode === "redo" && after[name] !== before[name]) {
            // A value that someone else's undo brought back can be another than the step gave. Its undo took that one away, so redo gives that one back.
            expect([wanted.get(step)!.get(name), takenAway.get(step)![name] ?? null]).toContain(after[name] ?? null);
            writes.get(name)!.push({ change: step, value: after[name] });
          }
        }
      }
    }),
    { numRuns: propertyRuns() },
  );
});
