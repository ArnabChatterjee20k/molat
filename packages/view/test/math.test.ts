// @vitest-environment happy-dom
// Equations on screen: TeX drawn as MathML, built from known elements only, and kept as TeX when it can't be read.
import type { Block, Doc, Inline } from "@molat/engine";
import { mathAttributes, mathTags } from "@molat/engine/math";
import { afterEach, describe, expect, it, vi } from "vitest";
import { drawMath, mountView, renderReadOnly, type EditorView } from "../src/index.ts";
import { createTestEditor } from "./editor.ts";

const math = (tex: string): Inline => ({ type: "math", attrs: { tex } });
const equation = (tex: string): Block => ({ id: "m", type: "math_block", attrs: { tex } });
const line = (...content: Inline[]): Block => ({ id: "p", type: "paragraph", content });

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.doUnmock("@molat/engine/math");
});

/** The view as a page has it that hasn't drawn a formula yet: with a way to say what comes near, and to let loading fail. */
async function freshPage(load?: () => Promise<never>) {
  let near = (_entries: { isIntersecting: boolean }[]): void => {};
  vi.resetModules();
  if (load) vi.doMock("@molat/engine/math", load);
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: { isIntersecting: boolean }[], self: { disconnect(): void }) => void) {
      near = (entries) => callback(entries, this);
    }
    observe(): void {}
    disconnect(): void {}
  });
  const fresh = await import("../src/index.ts");
  const el = document.createElement("div");
  document.body.append(el);
  const shown = fresh.renderReadOnly(el);
  shown.update([line({ text: "so " }, math("x^2")), equation("\\frac{a}{b}")]);
  return { el, shown, comeNear: (isIntersecting: boolean) => near([{ isIntersecting }]), drawMath: fresh.drawMath };
}

async function mount(...blocks: Block[]) {
  const el = document.createElement("div");
  document.body.append(el);
  const doc: Doc = { blocks };
  const editor = createTestEditor(doc);
  view = mountView(el, editor, { input: "contenteditable" });
  editor.view = view;
  // Loads the reader, so every drawing after this is made at once.
  await drawMath(document.createElement("div"), "x", true);
  await new Promise((resolve) => setTimeout(resolve));
  return { el, editor };
}

describe("equations", () => {
  it("are drawn as MathML in a line and on their own, and drawn again when they change", async () => {
    const { el, editor } = await mount(line({ text: "so " }, math("x^2")), equation("\\frac{a}{b}"));
    expect(el.querySelector(".molat-math math msup")!.textContent).toBe("x2");
    const block = el.querySelector<HTMLElement>('[data-block-id="m"]')!;
    expect(block.querySelector('math[display="block"] mfrac')!.textContent).toBe("ab");
    editor.run("setBlockAttrs", { blockId: "m", attrs: { tex: "\\sqrt{c}" } });
    expect(el.querySelector('[data-block-id="m"]')).toBe(block);
    expect(block.querySelector("math msqrt")!.textContent).toBe("c");
    editor.run("undo");
    expect(block.querySelector("math mfrac")).not.toBeNull();
  });

  it("show TeX that can't be read as its source, with a note", async () => {
    const tex = "\\href{https://a.b}{x} <b>y</b>";
    const { el } = await mount(line(math(tex)), equation(tex));
    const sources = [...el.querySelectorAll(".molat-math-source")];
    expect(sources.map((source) => source.textContent)).toEqual([tex, tex]);
    expect(el.querySelector(".molat-math-note")!.textContent).toContain("\\href");
    expect(el.querySelector<HTMLElement>(".molat-math")!.title).toContain("\\href");
    expect(el.querySelector("b, a")).toBeNull();
  });

  it("are built from MathML's own elements and attributes only", async () => {
    const host = document.createElement("div");
    expect(await drawMath(host, "\\text{<b>} \\left( \\begin{cases} a & b \\\\ c & d \\end{cases} \\right) \\mathbf{x} \\sum_{i}^{n}", true)).toBeNull();
    const drawn = [...host.querySelectorAll("*")];
    expect(drawn.length).toBeGreaterThan(10);
    for (const element of drawn) {
      expect(["math", ...mathTags]).toContain(element.localName);
      if (element.localName !== "math") for (const { name } of element.attributes) expect(mathAttributes).toContain(name);
    }
  });

  it("are drawn in a read-only view too", async () => {
    await drawMath(document.createElement("div"), "x", true);
    const el = document.createElement("div");
    renderReadOnly(el).update([equation("x^2")]);
    expect(el.querySelector("math msup")).not.toBeNull();
  });

  it("are blanks of about their size, holding their TeX, until one comes near", async () => {
    const { el, comeNear } = await freshPage();
    const blanks = () => [...el.querySelectorAll<HTMLElement>(".molat-math-blank")];
    expect(blanks().map((blank) => blank.textContent)).toEqual(["x^2", "\\frac{a}{b}"]);
    expect(blanks()[0]!.style.width).toMatch(/em$/);
    expect(blanks()[1]!.style.height).toMatch(/em$/);
    comeNear(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(el.querySelector("math")).toBeNull();
    comeNear(true);
    await vi.waitFor(() => expect(el.querySelectorAll("math")).toHaveLength(2));
    expect(blanks()).toEqual([]);
  });

  it("are all drawn once the field has loaded what draws them", async () => {
    const { el, drawMath: draw } = await freshPage();
    await draw(document.createElement("div"), "y", true);
    expect(el.querySelectorAll("math")).toHaveLength(2);
  });

  it("show their TeX while loading what draws them takes long", async () => {
    const { el, comeNear } = await freshPage(() => new Promise<never>(() => {}));
    vi.useFakeTimers();
    try {
      comeNear(true);
      vi.advanceTimersByTime(1_500);
      expect(el.querySelectorAll(".molat-math-slow")).toHaveLength(0);
      vi.advanceTimersByTime(1_000);
      expect(el.querySelectorAll(".molat-math-slow")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("show their TeX when what draws them doesn't load", async () => {
    const { el, shown, comeNear } = await freshPage(() => Promise.reject(new Error("offline")));
    comeNear(true);
    await vi.waitFor(() => expect(el.querySelectorAll(".molat-math-slow")).toHaveLength(2));
    expect([...el.querySelectorAll(".molat-math-source")].map((source) => source.textContent)).toEqual(["x^2", "\\frac{a}{b}"]);
    // Also one that is changed after that: nothing would show it otherwise.
    shown.update([equation("z")]);
    expect(el.querySelector(".molat-math-slow")?.textContent).toBe("z");
  });
});
