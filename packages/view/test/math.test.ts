// @vitest-environment happy-dom
// Equations on screen: TeX drawn as MathML, built from known elements only, and kept as TeX when it can't be read.
import type { Block, Doc, Inline } from "@molat/engine";
import { mathAttributes, mathTags } from "@molat/engine/math";
import { afterEach, describe, expect, it } from "vitest";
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
});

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
});
