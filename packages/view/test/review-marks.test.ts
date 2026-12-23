// @vitest-environment happy-dom
import { createEditor } from "@molat/engine";
import type { Actor, Block, Doc, Mark, Point, Selection } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { contrast, darkSurface, over, parsePaint, resolveLightDark, reviewStacks, white } from "../../../test-support/contrast.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { mountView, renderReadOnly, type EditorView } from "../src/index.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

const ada: Actor = { kind: "user", id: "Ada" };
const comment = (thread = "t1"): Mark => ({ type: "comment", attrs: { thread } });
const insertion = (author: Actor = ada, suggestion = "s1"): Mark => ({ type: "insertion", attrs: { suggestion, author: { ...author } } });
const deletion = (author: Actor = ada, suggestion = "s1"): Mark => ({ type: "deletion", attrs: { suggestion, author: { ...author } } });

function mount(doc: Doc, input: "contenteditable" | "editcontext" = "contenteditable") {
  const editor = createEditor({ doc, actor: { kind: "user", id: "local" } });
  const el = document.createElement("div");
  document.body.append(el);
  view = mountView(el, editor, { input, schema: editor.schema.spec });
  el.focus();
  view.focus();
  return { el, editor, view };
}

const para = (content: Block["content"], id = "p"): Block => ({ id, type: "paragraph", content });
const docOf = (...blocks: Block[]): Doc => ({ blocks });

/** A stand-in for Chromium's EditContext that holds text and selection; `compose` plays the IME. */
class StubEditContext extends EventTarget {
  static last: StubEditContext | undefined;
  text = "";
  selectionStart = 0;
  selectionEnd = 0;
  constructor() {
    super();
    StubEditContext.last = this;
  }
  updateText(start: number, end: number, text: string): void {
    this.text = this.text.slice(0, start) + text + this.text.slice(end);
  }
  updateSelection(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  updateControlBounds(): void {}
  updateSelectionBounds(): void {}
  updateCharacterBounds(): void {}
  compose(from: number, to: number, text: string): void {
    this.updateText(from, to, text);
    this.updateSelection(from + text.length, from + text.length);
    this.dispatchEvent(Object.assign(new Event("textupdate"), { updateRangeStart: from, updateRangeEnd: to, text, selectionStart: from + text.length, selectionEnd: from + text.length }));
  }
}

function withEditContext(run: () => void): void {
  const win = window as unknown as { EditContext?: unknown };
  win.EditContext = StubEditContext;
  try {
    run();
  } finally {
    view?.destroy();
    view = undefined;
    delete win.EditContext;
  }
}

describe("comment mark", () => {
  it("is a highlighted span that carries its thread id", () => {
    const { el } = mount(docOf(para([{ text: "see " }, { text: "this", marks: [comment("th-9")] }, { text: " now" }])));
    const span = el.querySelector('[data-block-id="p"] span[data-mark="comment"]')!;
    expect(span.getAttribute("data-comment-thread")).toBe("th-9");
    expect(span.getAttribute("aria-description")).toBe("Commented text");
    expect(span.textContent).toBe("this");
    expect(el.querySelector('[data-block-id="p"]')!.textContent).toBe("see this now");
  });

  it("leaves a thread id that is not a valid id off the element", () => {
    // The engine refuses such a mark, but a view can be handed blocks from anywhere.
    const el = document.createElement("div");
    renderReadOnly(el).update(docOf(para([{ text: "x", marks: [{ type: "comment", attrs: { thread: '"><script>' } }] }])).blocks);
    const span = el.querySelector('[data-mark="comment"]')!;
    expect(span.hasAttribute("data-comment-thread")).toBe(false);
    expect(el.querySelector("script")).toBeNull();
  });
});

describe("suggestion marks", () => {
  it("shows an insertion as ins with its suggestion id and an accessible description", () => {
    const { el } = mount(docOf(para([{ text: "new", marks: [insertion(ada, "s-7")] }])));
    const ins = el.querySelector("ins[data-mark='insertion']")!;
    expect(ins.getAttribute("data-suggestion")).toBe("s-7");
    expect(ins.getAttribute("aria-description")).toBe("Suggested insertion by Ada");
    expect(ins.textContent).toBe("new");
  });

  it("shows a deletion as del with its suggestion id and an accessible description", () => {
    const { el } = mount(docOf(para([{ text: "old", marks: [deletion({ kind: "agent", id: "writer", model: "m-1" }, "s-8")] }])));
    const del = el.querySelector("del[data-mark='deletion']")!;
    expect(del.getAttribute("data-suggestion")).toBe("s-8");
    expect(del.getAttribute("aria-description")).toBe("Suggested deletion by writer (m-1)");
    expect(del.textContent).toBe("old");
  });

  it("renders a replacement as a deletion next to an insertion", () => {
    const { el } = mount(docOf(para([{ text: "old", marks: [deletion()] }, { text: "new", marks: [insertion()] }])));
    expect(el.querySelector('[data-block-id="p"]')!.innerHTML).toMatch(/^<del [^>]*>old<\/del><ins [^>]*>new<\/ins>$/);
  });

  it("names authors as the app knows them, else by id, and again when it knows more", () => {
    const names = new Map([["u-1", "Ada Lovelace"], ["bot", "Writer"]]);
    const lookup = (author: Actor) => names.get(author.id);
    const editor = createEditor({
      doc: docOf(
        para([{ text: "a", marks: [insertion({ kind: "user", id: "u-1" })] }, { text: "b", marks: [deletion({ kind: "agent", id: "bot", model: "m-1" })] }, { text: "c", marks: [insertion({ kind: "user", id: "u-2" }, "s2")] }]),
        { id: "q", type: "paragraph", content: [{ text: "gone" }], suggestion: { kind: "remove", suggestion: "s3", author: { kind: "user", id: "u-2" } } },
      ),
    });
    const el = document.createElement("div");
    document.body.append(el);
    view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec, authorNames: lookup });
    const described = () => [...el.querySelectorAll("[data-suggestion], [data-block-suggestion]")].map((each) => each.getAttribute("aria-description")!.split(" by ")[1]);
    expect(described()).toEqual(["Ada Lovelace", "Writer (m-1)", "u-2", "u-2"]);
    const elements = [...el.querySelectorAll("*")];

    names.set("u-2", "Grace Hopper");
    view.setAuthorNames(lookup);
    expect(described()).toEqual(["Ada Lovelace", "Writer (m-1)", "Grace Hopper", "Grace Hopper"]);
    // Nothing is drawn again: the caret and a composition stay.
    expect([...el.querySelectorAll("*")]).toEqual(elements);
    // Text drawn later has the names too.
    editor.apply({ ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "x" }] }], actor: editor.actor });
    expect(described()).toEqual(["Ada Lovelace", "Writer (m-1)", "Grace Hopper", "Grace Hopper"]);

    view.setAuthorNames(null);
    expect(described()).toEqual(["u-1", "bot (m-1)", "u-2", "u-2"]);
  });

  it("cuts and cleans a name, and shows the id for one that is blank, not text, or can't be found", () => {
    const { el, view } = mount(docOf(para([{ text: "new", marks: [insertion()] }])));
    const shown = (names: () => unknown) => {
      view.setAuthorNames(names as () => string);
      return el.querySelector("ins")!.getAttribute("aria-description")!.replace("Suggested insertion by ", "");
    };
    expect(shown(() => " Ada\n\u202eLovelace ")).toBe("Ada Lovelace");
    expect(shown(() => "n".repeat(500_000))).toBe(`${"n".repeat(79)}…`);
    expect(shown(() => `"><img src=x>`)).toBe(`"><img src=x>`);
    for (const none of [() => "  ", () => 7, () => null, () => { throw new Error("offline"); }]) expect(shown(none)).toBe("Ada");
    expect(el.querySelector("img")).toBeNull();
  });

  it("renders text from the document as text, whatever the author's name holds", () => {
    const hostile = [`<script>alert(1)</script>`, `"><img src=x onerror=alert(1)>`, `a'b"c&amp;d`];
    for (const name of hostile) {
      const { el } = mount(docOf(para([{ text: "new", marks: [insertion({ kind: "user", id: name })] }])));
      expect(el.querySelector("script, img")).toBeNull();
      expect(el.querySelector("ins")!.getAttribute("aria-description")).toBe(`Suggested insertion by ${name}`);
      view!.destroy();
      view = undefined;
      document.body.replaceChildren();
    }
  });

  it("caps a very long author name", () => {
    const { el } = mount(docOf(para([{ text: "new", marks: [insertion({ kind: "user", id: "n".repeat(256) })] }])));
    const description = el.querySelector("ins")!.getAttribute("aria-description")!;
    expect(description.startsWith("Suggested insertion by nnn")).toBe(true);
    expect(description.length).toBeLessThanOrEqual(120);
    expect(description.endsWith("…")).toBe(true);
  });

  it("describes a mark with a malformed author without failing", () => {
    const bad: Mark = { type: "insertion", attrs: { suggestion: "s1", author: "nobody" } };
    const el = document.createElement("div");
    renderReadOnly(el).update(docOf(para([{ text: "new", marks: [bad] }])).blocks);
    expect(el.querySelector("ins")!.getAttribute("aria-description")).toBe("Suggested insertion by unknown author");
  });

  it("renders the same way read-only", () => {
    const el = document.createElement("div");
    renderReadOnly(el).update(docOf(para([{ text: "a", marks: [comment()] }, { text: "b", marks: [insertion()] }, { text: "c", marks: [deletion()] }])).blocks);
    expect(el.querySelector("[data-comment-thread]")).not.toBeNull();
    expect(el.querySelector("ins[data-suggestion]")!.getAttribute("aria-description")).toBe("Suggested insertion by Ada");
    expect(el.querySelector("del[data-suggestion]")!.getAttribute("aria-description")).toBe("Suggested deletion by Ada");
  });
});

describe("overlapping marks", () => {
  it("nests a comment over an insertion in a fixed order, whichever order the marks are listed", () => {
    const a = mount(docOf(para([{ text: "x", marks: [comment(), insertion()] }]))).el.innerHTML;
    view!.destroy();
    view = undefined;
    document.body.replaceChildren();
    const b = mount(docOf(para([{ text: "x", marks: [insertion(), comment()] }]))).el.innerHTML;
    expect(b).toBe(a);
    const { el } = mount(docOf(para([{ text: "x", marks: [insertion(), comment()] }], "q")));
    const outer = el.querySelector('[data-block-id="q"] > [data-mark]')!;
    expect(outer.getAttribute("data-mark")).toBe("comment");
    expect(outer.querySelector(":scope > ins")!.textContent).toBe("x");
  });

  it("keeps two threads over the same words as two nested spans", () => {
    const { el } = mount(docOf(para([{ text: "x", marks: [comment("a"), comment("b")] }])));
    const outer = el.querySelector('[data-block-id="p"] > [data-comment-thread]')!;
    expect(outer.getAttribute("data-comment-thread")).toBe("a");
    expect(outer.querySelector(":scope > [data-comment-thread]")!.getAttribute("data-comment-thread")).toBe("b");
  });

  it("puts comment, insertion and other marks around the same text without losing any", () => {
    const { el } = mount(docOf(para([{ text: "x", marks: [{ type: "bold" }, comment(), deletion()] }])));
    const p = el.querySelector('[data-block-id="p"]')!;
    for (const selector of ["strong", "[data-comment-thread]", "del"]) expect(p.querySelectorAll(selector)).toHaveLength(1);
    expect(p.textContent).toBe("x");
  });
});

describe("marks in other places", () => {
  it("marks an inline atom", () => {
    const { el } = mount(docOf(para([{ type: "mention", attrs: { id: "u1", label: "ana" }, marks: [comment("ta"), insertion()] }])));
    const atom = el.querySelector("[data-atom='mention']")!;
    expect(atom.closest("[data-comment-thread]")!.getAttribute("data-comment-thread")).toBe("ta");
    expect(atom.closest("ins")).not.toBeNull();
    expect(atom.getAttribute("contenteditable")).toBe("false");
  });

  it("marks text in a code block", () => {
    const code: Block = { id: "c", type: "code_block", content: [{ text: "let " }, { text: "a", marks: [deletion()] }, { text: "b", marks: [insertion(), comment()] }] };
    const { el } = mount(docOf(code));
    const codeEl = el.querySelector('[data-block-id="c"] code')!;
    expect(codeEl.querySelector("del")!.textContent).toBe("a");
    expect(codeEl.querySelector("ins")!.textContent).toBe("b");
    expect(codeEl.querySelector("[data-comment-thread]")!.textContent).toBe("b");
    expect(codeEl.textContent).toBe("let ab");
  });

  it("marks text in table cells and in the caption", () => {
    const table: Block = {
      id: "t",
      type: "table",
      children: [
        { id: "cap", type: "table_caption", content: [{ text: "Sales", marks: [comment("cap-t")] }] },
        { id: "c0", type: "table_column" },
        {
          id: "r0",
          type: "table_row",
          children: [{ id: "a", type: "table_cell", attrs: { column: "c0" }, children: [para([{ text: "cell", marks: [insertion(), deletion(ada, "s2")] }], "pa")] }],
        },
      ],
    };
    const { el } = mount(docOf(table));
    expect(el.querySelector("caption [data-comment-thread]")!.getAttribute("data-comment-thread")).toBe("cap-t");
    const cell = el.querySelector("td")!;
    expect(cell.querySelector("ins")!.textContent).toBe("cell");
    expect(cell.querySelector("del")!.getAttribute("data-suggestion")).toBe("s2");
  });
});

describe("styling", () => {
  it("styles marks from tokens, with underline and strike-through, no animation", () => {
    mount(docOf(para([{ text: "x" }])));
    const css = document.getElementById("molat-view-styles")!.textContent!;
    expect(css).toMatch(/\[data-mark="comment"\] \{[^}]*var\(--molat-comment-background/);
    expect(css).toMatch(/ins\[data-mark="insertion"\] \{(?=[^}]*text-decoration-line: underline)[^}]*var\(--molat-insertion-color/);
    expect(css).toMatch(/del\[data-mark="deletion"\] \{(?=[^}]*text-decoration-line: line-through)[^}]*var\(--molat-deletion-color/);
    expect(css).not.toMatch(/transition|animation/);
  });

  it("keeps its fallback colours readable on a light page and on a dark page, whatever the operating system prefers", () => {
    mount(docOf(para([{ text: "x" }])));
    const css = document.getElementById("molat-view-styles")!.textContent!;
    // The scheme comes from the host page (color-scheme), so a light-only page on a dark system stays light.
    expect(css).not.toMatch(/prefers-color-scheme/);
    const value = (name: string) => new RegExp(`--molat-view-${name}:\\s*(light-dark\\([^;]+\\));`).exec(css)![1]!;
    expect(css).not.toMatch(/var\(--molat-(insertion|deletion)-color, #/);
    for (const [scheme, page] of [["light", white], ["dark", darkSurface]] as const) {
      const paint = (name: string) => parsePaint(resolveLightDark(value(name), scheme));
      for (const { layers, text } of reviewStacks()) {
        let background = page;
        for (const layer of layers) background = over(paint(layer === "comment" ? "comment-background" : `${layer}-background`), background);
        expect(contrast(paint(`${text}-color`).color, background), `${scheme} ${layers.join(" > ")}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe("editing and selection through marked text", () => {
  const marked = docOf(
    para([{ text: "ab" }, { text: "cd", marks: [comment()] }, { text: "ef", marks: [insertion(), comment("t2")] }, { text: "gh", marks: [deletion()] }, { text: "ij" }]),
    para([{ text: "xy", marks: [comment()] }], "q"),
  );

  it("round-trips every offset through marked text", () => {
    const { view } = mount(marked);
    for (let offset = 0; offset <= 10; offset++) {
      const point: Point = { blockId: "p", offset };
      const dom = view.domFromPoint(point)!;
      expect(dom, `offset ${offset}`).not.toBeNull();
      expect(view.pointFromDOM(dom.node, dom.offset), `offset ${offset}`).toEqual(point);
    }
  });

  it("maps a DOM selection across marked text and blocks into the model", () => {
    const { editor, el } = mount(marked);
    const start = el.querySelector("[data-comment-thread]")!.firstChild!;
    const end = el.querySelector('[data-block-id="q"] [data-comment-thread]')!.firstChild!;
    document.getSelection()!.setBaseAndExtent(start, 1, end, 1);
    document.dispatchEvent(new Event("selectionchange"));
    expect(editor.selection).toEqual({ kind: "text", anchor: { blockId: "p", offset: 3 }, head: { blockId: "q", offset: 1 } } satisfies Selection);
  });

  it("puts a model selection across marks into the DOM", () => {
    const { editor, view } = mount(marked);
    editor.apply({ ops: [], actor: ada, selectionAfter: { kind: "text", anchor: { blockId: "p", offset: 3 }, head: { blockId: "p", offset: 7 } }, addToHistory: false });
    expect(view.selectionFromDOM()).toEqual({ kind: "text", anchor: { blockId: "p", offset: 3 }, head: { blockId: "p", offset: 7 } });
  });

  it("keeps text inside a mark editable: typed text appears inside the marked span", () => {
    const { editor, el } = mount(docOf(para([{ text: "ab" }, { text: "cd", marks: [comment()] }, { text: "ef" }])));
    editor.apply({ ops: [], actor: ada, selectionAfter: { kind: "text", anchor: { blockId: "p", offset: 3 }, head: { blockId: "p", offset: 3 } }, addToHistory: false });
    editor.run("insertText", { text: "!" });
    expect(el.querySelector("[data-comment-thread]")!.textContent).toBe("c!d");
    expect(el.querySelector('[data-block-id="p"]')!.textContent).toBe("abc!def");
  });

  it("maps selection through marked text with the EditContext input too", () => {
    withEditContext(() => {
      const { view } = mount(marked, "editcontext");
      expect(view.inputMode).toBe("editcontext");
      for (const offset of [0, 2, 4, 6, 8, 10]) {
        const point: Point = { blockId: "p", offset };
        const dom = view.domFromPoint(point)!;
        expect(view.pointFromDOM(dom.node, dom.offset)).toEqual(point);
      }
    });
  });

  it("renders a large run of marked text within the time budget", () => {
    const content = Array.from({ length: 2000 }, (_, i) => ({ text: "word ", marks: [comment(`t${i % 50}`), i % 2 ? insertion() : deletion()] }));
    const doc = docOf(para(content));
    mount(doc);
    view!.destroy();
    view = undefined;
    const { ms } = timeFastest(() => {
      mount(doc);
      view!.destroy(); // the next run mounts afresh, as the warm-up did
      view = undefined;
    });
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("typing inside a suggestion", () => {
  const typed = (): Doc => docOf(para([{ text: "ab" }, { text: "cd", marks: [insertion()] }, { text: "ef", marks: [deletion()] }, { text: "gh" }]));
  const caretAt = (offset: number): Selection => ({ kind: "text", anchor: { blockId: "p", offset }, head: { blockId: "p", offset } });
  const place = (editor: ReturnType<typeof mount>["editor"], offset: number) => editor.apply({ ops: [], actor: ada, selectionAfter: caretAt(offset), addToHistory: false });

  /** The text of the block, and whether the typed "X" carries a suggestion mark. */
  function readBack(editor: ReturnType<typeof mount>["editor"]) {
    const runs = (editor.doc.blocks[0]!.content ?? []).filter((inline): inline is { text: string; marks?: readonly Mark[] } => "text" in inline);
    const x = runs.find((run) => run.text.includes("X"))!;
    return { text: runs.map((run) => run.text).join(""), xIsSuggested: (x.marks ?? []).some((mark) => mark.type === "insertion" || mark.type === "deletion") };
  }

  for (const [name, offset, text] of [["an insertion", 3, "abcXdefgh"], ["a deletion", 5, "abcdeXfgh"]] as const) {
    it(`takes a typed character inside ${name} through beforeinput`, () => {
      const { editor, el, view } = mount(typed());
      place(editor, offset);
      const event = new InputEvent("beforeinput", { inputType: "insertText", data: "X", bubbles: true, cancelable: true });
      el.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(readBack(editor)).toEqual({ text, xIsSuggested: false });
      expect(editor.selection).toEqual(caretAt(offset + 1));
      expect(view.selectionFromDOM()).toEqual(caretAt(offset + 1));
      expect(el.textContent).toBe(text);
    });

    it(`takes a typed character inside ${name} through textupdate`, () => {
      withEditContext(() => {
        const { editor, el, view } = mount(typed(), "editcontext");
        place(editor, offset);
        StubEditContext.last!.compose(offset, offset, "X");
        expect(readBack(editor)).toEqual({ text, xIsSuggested: false });
        expect(editor.selection).toEqual(caretAt(offset + 1));
        expect(view.selectionFromDOM()).toEqual(caretAt(offset + 1));
        expect(el.textContent).toBe(text);
      });
    });
  }
});
