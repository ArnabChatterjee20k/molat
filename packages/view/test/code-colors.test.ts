// @vitest-environment happy-dom
// Which code has colors. happy-dom has no CSS highlights and never reports what is near the viewport, so these are
// stand-ins with the browser's shape; apps/playground/e2e/code-block.spec.ts checks the real ones.
import type { Block, Doc } from "@molat/engine";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MAX_COLORED_LENGTH } from "../src/code-colors.ts";
import { mountView, type EditorView } from "../src/index.ts";
import { createTestEditor } from "./editor.ts";

class FakeHighlight extends Set<StaticRange> {
  priority = 0;
}
class FakeObserver {
  static current: FakeObserver | undefined;
  static readonly all: FakeObserver[] = [];
  readonly observed = new Set<Element>();
  readonly #callback: (entries: { isIntersecting: boolean; target: Element }[]) => void;
  constructor(callback: (entries: { isIntersecting: boolean; target: Element }[]) => void) {
    this.#callback = callback;
    FakeObserver.current = this;
    FakeObserver.all.push(this);
  }
  observe(target: Element): void {
    this.observed.add(target);
  }
  unobserve(target: Element): void {
    this.observed.delete(target);
  }
  disconnect(): void {
    this.observed.clear();
  }
  report(target: Element, isIntersecting: boolean): void {
    this.#callback([{ isIntersecting, target }]);
  }
}

let registry: Map<string, FakeHighlight>;
let view: EditorView | undefined;

beforeEach(() => {
  registry = new Map();
  FakeObserver.current = undefined;
  FakeObserver.all.length = 0;
  vi.stubGlobal("CSS", { ...globalThis.CSS, highlights: registry });
  vi.stubGlobal("Highlight", FakeHighlight);
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  vi.stubGlobal("StaticRange", class {
    constructor(init: StaticRangeInit) {
      Object.assign(this, init);
    }
  });
});
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const code = (id: string, text: string, language?: string): Block => ({ id, type: "code_block", ...(language === undefined ? {} : { attrs: { language } }), content: [{ text }] });

function show(...blocks: Block[]) {
  const editor = createTestEditor({ blocks } satisfies Doc);
  const element = document.createElement("div");
  document.body.append(element);
  editor.view = view = mountView(element, editor, { input: "contenteditable" });
  const drawn = (id: string) => element.querySelector<HTMLElement>(`[data-block-id="${id}"]`)!;
  const near = (id: string, isNear = true) => FakeObserver.current!.report(drawn(id), isNear);
  return { editor, element, near };
}

/** What is colored now, as `kind text`, in the order of the kinds. */
const colored = (): string[] =>
  [...registry].flatMap(([name, highlight]) =>
    [...highlight].map(({ startContainer, startOffset, endOffset }) => `${name.replace("molat-code-", "")} ${(startContainer as Text).data.slice(startOffset, endOffset)}`),
  );
const settled = () => vi.dynamicImportSettled();

describe("code colors", () => {
  test("cover the code near the viewport, and only that, without a change to its elements", async () => {
    const { element, near } = show(code("a", "let a", "js"), code("b", "let b", "js"));
    const html = element.innerHTML;
    await settled();
    expect(colored()).toEqual([]);
    near("a");
    await settled();
    expect(colored()).toEqual(["keyword let"]);
    near("b");
    expect(colored()).toEqual(["keyword let", "keyword let"]);
    near("a", false);
    near("b", false);
    expect(colored()).toEqual([]);
    expect(element.innerHTML).toBe(html);
  });

  test("lie below highlights of found text", async () => {
    const { near } = show(code("a", "let a", "js"));
    near("a");
    await settled();
    expect(registry.get("molat-code-keyword")!.priority).toBeLessThan(new FakeHighlight().priority);
  });

  test("follow typing, a change from elsewhere, undo and a new language in the same step", async () => {
    const { editor, near } = show(code("a", "let a", "js"));
    near("a");
    await settled();
    editor.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 5, inlines: [{ text: " = 1" }] }], actor: { kind: "user", id: "ben" } });
    expect(colored()).toEqual(["keyword let", "constant 1"]);
    editor.run("setBlockType", { type: "code_block", attrs: { language: "json" }, blockId: "a" });
    expect(colored()).toEqual(["constant let", "constant a", "constant 1"]);
    editor.run("undo");
    expect(colored()).toEqual(["keyword let", "constant 1"]);
    editor.run("setBlockType", { type: "code_block", blockId: "a" });
    expect(colored()).toEqual([]);
  });

  test("leave a language nobody here knows, and plain text, as they are", async () => {
    const { element, near } = show(code("a", "let a", "mermaid"), code("b", "let a"), code("c", "let a", "text"));
    for (const id of ["a", "b", "c"]) near(id);
    await settled();
    expect(colored()).toEqual([]);
    expect(element.querySelector<HTMLElement>("code")!.dataset.language).toBe("mermaid");
  });

  test("go with the block, and with the view", async () => {
    const { editor, near } = show(code("a", "let a", "js"), code("b", "let b", "js"));
    near("a");
    near("b");
    await settled();
    editor.apply({ ops: [{ type: "remove_block", blockId: "a" }], actor: editor.actor });
    expect(colored()).toEqual(["keyword let"]);
    expect(FakeObserver.current!.observed.size).toBe(1);
    view!.destroy();
    expect(colored()).toEqual([]);
    expect(FakeObserver.current!.observed.size).toBe(0);
  });

  test("reach across comments, and leave suggested text its own color", async () => {
    const author = { kind: "user", id: "ben" };
    const { near } = show({
      id: "a",
      type: "code_block",
      attrs: { language: "js" },
      content: [{ text: "'one " }, { text: "two", marks: [{ type: "comment", attrs: { thread: "t" } }] }, { text: "' + " }, { text: "'new'", marks: [{ type: "insertion", attrs: { suggestion: "s", author } }] }, { text: " + 'z'" }],
    });
    near("a");
    await settled();
    expect(colored()).toEqual(["string 'one ", "string two", "string '", "string 'z'"]);
  });

  test("go when someone suggests removing the block", async () => {
    const { editor, near } = show(code("a", "let a", "js"), code("b", "x"));
    near("a");
    await settled();
    editor.apply({ ops: [{ type: "set_block", blockId: "a", suggestion: { kind: "remove", suggestion: "s", author: { kind: "user", id: "ben" } } }], actor: editor.actor });
    expect(colored()).toEqual([]);
  });

  test("come with a block of a large document once it is drawn", async () => {
    const lines = Array.from({ length: 1200 }, (_, i): Block => ({ id: `p${i}`, type: "paragraph", content: [{ text: "x" }] }));
    const { element, near } = show(...lines.slice(0, 1000), code("a", "let a", "js"), ...lines.slice(1000));
    expect(FakeObserver.all).toHaveLength(1);
    expect(element.querySelector('[data-block-id="a"]')).toBeNull();
    const [placeholders] = FakeObserver.all;
    for (const placeholder of [...placeholders!.observed]) placeholders!.report(placeholder, true);
    near("a");
    await settled();
    expect(colored()).toEqual(["keyword let"]);
  });

  test("stop at a set length", async () => {
    const { near } = show(code("a", `${"x ".repeat(MAX_COLORED_LENGTH / 2)}'past'`, "js"));
    near("a");
    await settled();
    expect(colored()).toEqual([]);
  });

  test("do without a browser that has no highlights", () => {
    vi.stubGlobal("Highlight", undefined);
    const { editor } = show(code("a", "let a", "js"));
    expect(FakeObserver.current).toBeUndefined();
    expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "x" }] }], actor: editor.actor }).ok).toBe(true);
  });
});
