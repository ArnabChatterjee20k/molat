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
const edit = (state: EditorState, actor: Actor, ops: readonly Operation[], isRemote = false): EditorState =>
  must(applyTransaction(state, { ops, actor, ...(isRemote ? { addToHistory: false } : {}) }, { time: (time += 5000) })).state;
/** Changes some of the block's attrs, and its type when given. Null takes an attr away. */
const setOp = (state: EditorState, attrs: Attrs, blockType?: string): Operation => ({
  type: "set_block",
  blockId: "b",
  ...(blockType ? { blockType } : {}),
  attrs: Object.fromEntries(Object.entries({ ...(blockType ? {} : blockIn(state).attrs), ...attrs }).filter(([, value]) => value !== null)),
});
const set = (state: EditorState, actor: Actor, attrs: Attrs, blockType?: string, isRemote = false) => edit(state, actor, [setOp(state, attrs, blockType)], isRemote);

describe.each(["auto", "mapped", "shortened"] as const)("undoing a change to a block's settings (%s)", (path) => {
  const take = (state: EditorState, mode: "undo" | "redo" = "undo", actor = ana): EditorState => must(replay(state, actor, mode, { time: (time += 5000) }, path)).state;

  it.each([["here", false], ["from elsewhere", true]])("keeps a caption written since %s, and redo gives the size back", (_, isRemote) => {
    let state = set(open(image({ width: 100, height: 50 })), ana, { width: 200, height: 100 });
    state = set(state, ben, { caption: "Us" }, undefined, isRemote);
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

  it("takes back what her own editor added without recording it, like the size of a picture once it loads", () => {
    const start = open(image({ width: 320 }));
    const loaded = set(set(start, ana, { src: "b.png" }), ana, { height: 400 }, undefined, true);
    expect(settingsOf(take(loaded))).toEqual({ type: "image", src: "a.png", width: 320 });
    const uploaded = set(set(start, ana, { src: "blob:1" }), ana, { src: "b.png" }, undefined, true);
    expect(settingsOf(take(uploaded))).toEqual({ type: "image", src: "a.png", width: 320 });
    // Someone else's size stays, and so does what the step didn't touch.
    expect(settingsOf(take(set(loaded, ben, { width: 500, height: 625 })))).toEqual({ type: "image", src: "a.png", width: 500, height: 625 });
    expect(settingsOf(take(set(loaded, ana, { caption: "Us" }, undefined, true)))).toEqual({ type: "image", src: "a.png", width: 320, caption: "Us" });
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
    const elsewhere = set(set(start, ben, { align: "center" }, undefined, true), ben, { align: "right" }, undefined, true);
    expect(settingsOf(take(elsewhere)).align).toBe("left");
  });

  it("leaves what someone else set, in the steps before as well", () => {
    let state = set(set(open(image({ width: 100 })), ana, { width: 200 }), ana, { width: 300 });
    state = set(state, ben, { width: 200 }, undefined, true);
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
  for (let i = 0; i < 20; i++) state = edit(state, ben, Array.from({ length: 1000 }, (_, n): Operation => ({ type: "set_block", blockId: "b", attrs: { src: "a.png", width: 200, caption: `${i} ${n}` } })), true);
  expect(timeFastest(() => settingsOf(must(replay(state, ana, "undo", { time })).state)).ms).toBeLessThan(timeBudgetMs());
  expect(settingsOf(must(replay(state, ana, "undo", { time })).state)).toEqual({ type: "image", src: "a.png", width: 100, caption: "19 999" });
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
        for (const name of names) {
          const list = writes.get(name)!;
          const isLast = list.at(-1)?.change === step;
          if (mode === "undo") writes.set(name, list.filter(({ change }) => change !== step));
          if (mode === "undo" ? !isLast : !wanted.get(step)!.has(name)) expect(after[name], name).toEqual(before[name]);
          if (mode === "redo" && after[name] !== before[name]) {
            expect(after[name] ?? null).toBe(wanted.get(step)!.get(name));
            writes.get(name)!.push({ change: step, value: after[name] });
          }
        }
      }
    }),
    { numRuns: propertyRuns() },
  );
});
