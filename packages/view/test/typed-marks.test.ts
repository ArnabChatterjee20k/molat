// @vitest-environment happy-dom
// Formatting while typing: signs around text, "---" and web addresses, and what stays as typed.
import { findSuggestions } from "@molat/engine";
import type { Block, Doc, Inline, Mark, Selection } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { mountView, type EditorView } from "../src/index.ts";
import { createTestEditor, paragraphs } from "./editor.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

const at = (blockId: string, offset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });

function mount(doc: Doc, selection: Selection) {
  view?.destroy();
  document.body.replaceChildren();
  const el = document.createElement("div");
  document.body.append(el);
  const editor = createTestEditor(doc, selection);
  view = mountView(el, editor, { input: "contenteditable" });
  editor.view = view;
  el.focus();
  view.focus();
  const send = (inputType: string, data?: string) => el.dispatchEvent(new InputEvent("beforeinput", { inputType, ...(data ? { data } : {}), bubbles: true, cancelable: true }));
  /** Types text a key at a time; "\n" is Enter. */
  const type = (text: string) => {
    for (const key of text) key === "\n" ? send("insertParagraph") : send("insertText", key);
  };
  return { el, editor, send, type };
}

/** Text with its marks: "[bold:x]", and "[link=href:x]". */
const shown = (block: Block | undefined): string =>
  (block?.content ?? []).map((inline: Inline) => {
    const text = "text" in inline ? String(inline.text) : `<${(inline as { type: string }).type}>`;
    const marks = ((inline.marks ?? []) as readonly Mark[]).filter((m) => m.type !== "insertion").map((m) => (m.type === "link" ? `link=${String(m.attrs?.href)}` : m.type)).sort();
    return marks.length ? `[${marks.join("+")}:${text}]` : text;
  }).join("");

const typed = (text: string, doc = paragraphs("")) => {
  const { editor, type } = mount(doc, at("p1", 0));
  type(text);
  return editor.doc.blocks.map(shown).join("\n");
};

describe("signs around text", () => {
  it.each([
    ["**bold**", "[bold:bold]"],
    ["an *italic* word", "an [italic:italic] word"],
    ["_italic_, (_so_)", "[italic:italic], ([italic:so])"],
    ["**see https://a.example** x", "[bold:see ][bold+link=https://a.example:https://a.example] x"],
    ["***both***", "[bold+italic:both]"],
    ["`code` after", "[code:code] after"],
    ["~~gone~~", "[strike:gone]"],
    ["(**a b**), c", "([bold:a b]), c"],
    ["**2 * 3** x", "[bold:2 * 3] x"],
    ["**bold *in* it** x", "[bold:bold ][bold+italic:in][bold: it] x"],
    ["`*a*` *b*", "[code:*a*] [italic:b]"],
    ["**use `x` now** y", "[bold:use ][code:x][bold: now] y"],
    ["`curl https://a.example -o x` y", "[code:curl https://a.example -o x] y"],
    ["*a* and *b*", "[italic:a] and [italic:b]"],
    ["😀**b**", "😀[bold:b]"],
  ])("%s becomes %s", (text, expected) => expect(typed(text)).toBe(expected));

  it.each(["2 * 3 * 4", "2*3*4", "2**3**4", "snake_case_name", "file_name_", "__init__", "2 _ 3 _ 4", "https://a.example/_b_/c_", "_a https://a.example/b_c_", "www.a.example/*b*", "**", "****", "** a **", "*a *", "~one~", "``", "a ** b ** c", "\\*a*", "5* and 6*", "*a\n b*", "``a`", "**a*"])("%s stays as typed", (text) => expect(typed(text)).toBe(text));

  it("one undo gives back what was typed, with the caret after it, and typing goes on from there", () => {
    for (const text of ["**bold**", "*i*", "_i_", "`c`", "~~s~~", "x ***b***"]) {
      const { editor, type } = mount(paragraphs(""), at("p1", 0));
      type(text);
      const formatted = shown(editor.doc.blocks[0]);
      expect(formatted).not.toBe(text);
      editor.run("undo");
      expect(shown(editor.doc.blocks[0])).toBe(text);
      expect(editor.selection).toEqual(at("p1", text.length));
      editor.run("redo");
      expect(shown(editor.doc.blocks[0])).toBe(formatted);
      editor.run("undo");
      type("!");
      expect(shown(editor.doc.blocks[0])).toBe(`${text}!`);
    }
  });

  it("works in the middle of a line, also right before a word", () => {
    const first = mount(paragraphs("see **this now"), at("p1", 10));
    first.type("**");
    expect(shown(first.editor.doc.blocks[0])).toBe("see [bold:this] now");
    // There a "_" may be the first of a name.
    const name = mount(paragraphs("see _snakecase"), at("p1", 10));
    name.type("_");
    expect(shown(name.editor.doc.blocks[0])).toBe("see _snake_case");
    const second = mount(paragraphs("see word"), at("p1", 4));
    second.type("*this* ");
    expect(shown(second.editor.doc.blocks[0])).toBe("see [italic:this] word");
  });

  it("keeps bold that was on already", () => {
    const { editor, type } = mount({ blocks: [{ id: "p1", type: "paragraph", content: [{ text: "a ", marks: [{ type: "bold" }] }] }] }, at("p1", 2));
    type("**b** c");
    expect(shown(editor.doc.blocks[0])).toBe("[bold:a b c]");
  });

  it("does nothing in a code block, in code, or on a paste", () => {
    const code = mount({ blocks: [{ id: "c", type: "code_block", content: [] }] }, at("c", 0));
    code.type("**a** https://a.example ");
    expect(shown(code.editor.doc.blocks[0])).toBe("**a** https://a.example ");
    const inline = mount({ blocks: [{ id: "p1", type: "paragraph", content: [{ text: "x", marks: [{ type: "code" }] }] }] }, at("p1", 1));
    inline.type(" *a*");
    expect(shown(inline.editor.doc.blocks[0])).toBe("[code:x *a*]");
    const pasted = mount(paragraphs(""), at("p1", 0));
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => (type === "text/plain" ? "**a** https://a.example " : "") } });
    pasted.el.dispatchEvent(event);
    expect(shown(pasted.editor.doc.blocks[0])).toBe("**a** https://a.example ");
  });
});

describe("--- on a line of its own", () => {
  it("becomes a divider, with the caret on the line after it, and one undo gives it back", () => {
    const { editor, type } = mount(paragraphs(""), at("p1", 0));
    type("---");
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["horizontal_rule", "paragraph"]);
    editor.run("undo");
    expect(editor.doc.blocks.map(shown)).toEqual(["---"]);
    expect(editor.selection).toEqual(at("p1", 3));
  });

  it("stays as typed with text before or after it", () => {
    expect(typed("a---")).toBe("a---");
    const { editor, type } = mount(paragraphs("rest"), at("p1", 0));
    type("---");
    expect(shown(editor.doc.blocks[0])).toBe("---rest");
  });
});

describe("web addresses", () => {
  it.each([
    ["https://a.example/x?y=1#z ", "[link=https://a.example/x?y=1#z:https://a.example/x?y=1#z] "],
    ["see www.a.example, ok", "see [link=https://www.a.example:www.a.example], ok"],
    ["(https://a.example/b_(c)). ", "([link=https://a.example/b_(c):https://a.example/b_(c)]). "],
    ["https://a.example\nnext", "[link=https://a.example:https://a.example]\nnext"],
    ["http://localhost:3000 ", "[link=http://localhost:3000:http://localhost:3000] "],
  ])("%j becomes a link", (text, expected) => expect(typed(text)).toBe(expected));

  it.each(["https://a.example", "https:// ", "www.a ", "www. ", "javascript:alert(1) ", "a.example ", "read.md ", "https://ada@a.example ", "http://a:b@c.example ", "xhttps://a.example ", "https://[ "])("%j stays as typed", (text) => expect(typed(text)).toBe(text));

  it("one undo after a space or Enter takes only the link off", () => {
    for (const end of [" ", "\n"]) {
      const { editor, type } = mount(paragraphs(""), at("p1", 0));
      type(`https://a.example${end}`);
      const { selection } = editor;
      expect(shown(editor.doc.blocks[0])).toContain("[link=");
      editor.run("undo");
      expect(editor.doc.blocks.map(shown).join("\n")).toBe(`https://a.example${end}`);
      expect(editor.selection).toEqual(selection);
      type("x ");
      expect(editor.doc.blocks.map(shown).join("\n")).toBe(`https://a.example${end}x `);
    }
  });

  it("leaves a link that is there, and links before a line break", () => {
    const { editor, type } = mount({ blocks: [{ id: "p1", type: "paragraph", content: [{ text: "https://a.example", marks: [{ type: "link", attrs: { href: "https://b.example" } }] }] }] }, at("p1", 17));
    type(" ");
    expect(shown(editor.doc.blocks[0])).toBe("[link=https://b.example:https://a.example] ");
    const second = mount(paragraphs("https://a.example"), at("p1", 17));
    second.send("insertLineBreak");
    expect(shown(second.editor.doc.blocks[0])).toBe("[link=https://a.example:https://a.example]<hard_break>");
  });
});

describe("while suggesting", () => {
  const suggesting = (text: string, start = "", offset = 0) => {
    const mounted = mount(paragraphs(start), at("p1", offset));
    expect(mounted.editor.run("setSuggesting", { on: true }).ok).toBe(true);
    mounted.type(text);
    return mounted.editor;
  };

  it("formats what this person suggests, and rejecting it leaves nothing", () => {
    for (const [text, expected] of [["**a** b", "[bold:a] b"], ["https://a.example ", "[link=https://a.example:https://a.example] "]] as const) {
      const editor = suggesting(text);
      expect(shown(editor.doc.blocks[0])).toBe(expected);
      const suggestions = findSuggestions(editor.doc).map((s) => s.id);
      expect(editor.doc.blocks[0]!.content!.every((i) => i.marks?.some((m) => m.type === "insertion"))).toBe(true);
      expect(editor.run("rejectSuggestions", { suggestions }).ok).toBe(true);
      expect(shown(editor.doc.blocks[0])).toBe("");
    }
  });

  it("leaves text that isn't a suggestion as it is", () => {
    expect(shown(suggesting("**", "see **this", 10).doc.blocks[0])).toBe("see **this**");
  });
});

it("stays fast on a very long line of signs or an endless address", () => {
  for (const line of ["*a ".repeat(100_000), "_a ".repeat(100_000), `_a https://${"_".repeat(300_000)}`, "_a_b".repeat(75_000), "*".repeat(300_000), "`a".repeat(150_000), `https://a.example/${"(".repeat(300_000)}`, `www.${".".repeat(300_000)}`]) {
    const { type } = mount(paragraphs(line), at("p1", line.length));
    expect(timeFastest(() => type("* ` _")).ms).toBeLessThan(timeBudgetMs());
  }
});
