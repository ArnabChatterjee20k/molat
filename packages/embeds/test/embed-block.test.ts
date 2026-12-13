// @vitest-environment happy-dom
// @vitest-environment-options { "settings": { "disableIframePageLoading": true, "disableJavaScriptFileLoading": true, "disableCSSFileLoading": true, "handleDisabledFileLoadingAsSuccess": true } }
import { exportDocx } from "@molat/convert";
import { createEditor } from "@molat/engine";
import type { Attrs, Block, Doc, Editor } from "@molat/engine";
import { mountView, type EditorView } from "@molat/view";
import { unzipSync } from "fflate";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { MolatEmbed, defineMolatEmbed, embedAttrsFor, embedBlock, matchEmbed, toBlockAttrs } from "../src/index.ts";

const VIDEO = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const videoAttrs = (): Attrs => toBlockAttrs(matchEmbed(VIDEO)!);
const paragraph = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const embed = (id: string, attrs: Attrs = videoAttrs()): Block => ({ id, type: "embed", attrs });
const user = { kind: "user", id: "local" } as const;

function editorWith(doc: Doc): Editor {
  return createEditor({ blocks: [embedBlock], doc, actor: user });
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

beforeAll(() => defineMolatEmbed());
let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

describe("the embed block's attrs", () => {
  it("accepts what matchEmbed and linkEmbed produce", () => {
    const link = embedAttrsFor("https://example.com/a-page")!;
    expect(link).toEqual({ provider: "link", id: "", url: "https://example.com/a-page" });
    const editor = editorWith({ blocks: [embed("v"), embed("l", link), paragraph("p")] });
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["embed", "embed", "paragraph"]);
  });

  it("keeps an attr it doesn't declare as data, and never renders it", () => {
    const attrs = { ...videoAttrs(), html: "<b>stored</b>" };
    const editor = editorWith({ blocks: [embed("e", attrs)] });
    expect(editor.doc.blocks[0]!.attrs).toEqual(attrs);
    const element = document.createElement("molat-embed") as MolatEmbed;
    element.attrs = attrs;
    expect(element.embed).not.toBeNull();
    expect(element.embed!.html).toBeUndefined();
  });

  it("refuses hostile attrs from a stored document or a peer", () => {
    const base = videoAttrs();
    const hostile: Attrs[] = [
      { ...base, url: "javascript:alert(1)" },
      { ...base, url: "https://user:pw@example.com/" },
      { ...base, url: "https://example.com/ x" },
      { ...base, url: "x".repeat(3000) },
      { ...base, provider: "../youtube" },
      { ...base, provider: "" },
      { ...base, id: "a\u0000b" },
      { ...base, id: "\uD800" },
      { ...base, thumbnail: "data:image/svg+xml,<svg onload=alert(1)>" },
      { ...base, thumbnail: "javascript:x" },
      { ...base, title: "a‮b" },
      { ...base, title: "x".repeat(400) },
      { ...base, start: -1 },
      { ...base, width: 0 },
      { ...base, aspect: 1e9 },
      { provider: "youtube", id: "x" },
    ];
    for (const attrs of hostile) {
      expect(codeOf(() => editorWith({ blocks: [embed("e", attrs)] })), JSON.stringify(attrs).slice(0, 80)).toBe("schema_violation");
    }
  });
});

describe("the embed block in Markdown and HTML", () => {
  it("reads a bare http(s) URL on its own line, and nothing else", () => {
    expect(embedAttrsFor(VIDEO)).toEqual(videoAttrs());
    expect(embedAttrsFor("  https://example.com/x  ")).toEqual({ provider: "link", id: "", url: "https://example.com/x" });
    for (const line of ["example.com", "notes.md", "see https://example.com", "https://example.com and more", "javascript:alert(1)", "ftp://example.com/x", "", "<https://example.com>"]) {
      expect(embedAttrsFor(line), line).toBeNull();
    }
  });

  it("reads a long hostile line in bounded time", () => {
    const lines = ["https://" + "a".repeat(300_000), "https://" + "a.".repeat(150_000), "h".repeat(300_000), "https://x/" + " ".repeat(300_000) + "y"];
    for (const line of lines) embedAttrsFor(line); // warm-up
    for (const line of lines) expect(embedAttrsFor(line)).toBeNull();
    const { ms } = timeFastest(() => {
      for (const line of lines) embedAttrsFor(line);
    });
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("gives only attrs the block can store: a provider match it can't is a link card, or nothing", () => {
    const urls = [
      "https://www.google.com/maps/embed?pb=!" + "1m".repeat(300),
      "https://www.google.com/maps?q=Times%0ASquare",
      "https://www.google.com/maps/place/A%0AB",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=99999999",
      "https://example.com/" + "é".repeat(400),
    ];
    for (const url of urls) {
      const attrs = embedAttrsFor(url);
      if (attrs === null) continue;
      expect(codeOf(() => editorWith({ blocks: [embed("e", attrs)] })), url.slice(0, 60)).toBeUndefined();
    }
    expect(embedAttrsFor("https://www.google.com/maps?q=Times%0ASquare")).toMatchObject({ provider: "link" });
    expect(embedAttrsFor("https://example.com/" + "é".repeat(400))).toBeNull();
  });

  it("round-trips through its Markdown line", () => {
    for (const attrs of [videoAttrs(), embedAttrsFor("https://example.com/a?b=1#c")!]) {
      const line = embedBlock.toMarkdown!(embed("e", attrs));
      expect(line).not.toMatch(/\s/);
      expect(embedBlock.fromMarkdown!(line)).toEqual(attrs);
    }
  });

  it("writes HTML with the URL escaped", () => {
    const attrs = embedAttrsFor(`https://example.com/?q="x"&a='b'`)!;
    const html = embedBlock.toHTML!(embed("e", attrs));
    expect(html).toBe('<p><a href="https://example.com/?q=%22x%22&amp;a=%27b%27">https://example.com/?q=%22x%22&amp;a=%27b%27</a></p>');
    // A block that slipped past validation (e.g. read without the schema) writes nothing.
    expect(embedBlock.toHTML!(embed("e", { provider: "link", id: "", url: "javascript:alert(1)" }))).toBe("");
    expect(embedBlock.toMarkdown!(embed("e", { provider: "link", id: "", url: "javascript:alert(1)" }))).toBe("");
  });
});

describe("insertEmbed, the command agents use", () => {
  it("inserts after the selected block and is one undo step", () => {
    const editor = editorWith({ blocks: [paragraph("a", "first"), paragraph("b", "second")] });
    expect(editor.run("insertEmbed", { url: VIDEO, after: "a" }).ok).toBe(true);
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["paragraph", "embed", "paragraph"]);
    expect(editor.doc.blocks[1]!.attrs).toEqual(videoAttrs());
    editor.run("undo");
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["paragraph", "paragraph"]);
  });

  it("has a slash menu entry that asks for the URL, and runs as one undo step with it", () => {
    const menu = embedBlock.menu!;
    expect(menu).toMatchObject({ label: "Embed", command: "insertEmbed", input: { name: "url", label: "Paste a link" } });
    const editor = editorWith({ blocks: [paragraph("a", "")] });
    expect(editor.can(menu.command, menu.args)).toBe(false);
    expect(editor.run(menu.command, { ...menu.args, [menu.input!.name]: VIDEO }).ok).toBe(true);
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["paragraph", "embed"]);
    editor.run("undo");
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["paragraph"]);
  });

  it("refuses bad args with a code and a fix", () => {
    const editor = editorWith({ blocks: [paragraph("a")] });
    for (const args of [{}, { url: 42 }, { url: "javascript:alert(1)" }, { url: "x".repeat(5000) }]) {
      const result = editor.run("insertEmbed", args);
      expect(result).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
      expect(result.ok || result.error.fix).toBeTruthy();
    }
    expect(editor.run("insertEmbed", { url: VIDEO, after: "nope" })).toMatchObject({ ok: false, error: { code: "block_not_found" } });
  });
});

describe("pasting a URL in the editor", () => {
  function mount(doc: Doc) {
    const editor = editorWith(doc);
    const el = document.createElement("div");
    document.body.append(el);
    view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec, customBlocks: [embedBlock] });
    return { el, editor };
  }

  function paste(el: HTMLElement, text: string): void {
    const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => (type === "text/plain" ? text : "") } });
    el.dispatchEvent(event);
  }

  it("makes an embed shown by <molat-embed>, and undo turns it back into a link", () => {
    const { el, editor } = mount({ blocks: [paragraph("p")] });
    paste(el, VIDEO);
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["embed", "paragraph"]);
    const element = el.querySelector("molat-embed") as MolatEmbed;
    expect(element).toBeInstanceOf(MolatEmbed);
    expect(element.attrs).toEqual(videoAttrs());
    expect(element.shadowRoot!.querySelector("button")).not.toBeNull();

    editor.run("undo");
    expect(editor.doc.blocks).toEqual([{ id: "p", type: "paragraph", content: [{ text: VIDEO, marks: [{ type: "link", attrs: { href: VIDEO } }] }] }]);
    expect(el.querySelector("molat-embed")).toBeNull();
    expect(el.querySelector("a")?.getAttribute("href")).toBe(VIDEO);
  });

  it("selects the embed on a click in its gutter, and leaves a click on its facade to the element", () => {
    const { el, editor } = mount({ blocks: [paragraph("p", "x"), embed("e")] });
    const element = el.querySelector("molat-embed") as MolatEmbed;
    const style = element.shadowRoot!.querySelector("style")!.textContent!;
    expect(style).toContain(":host([data-block-id]) { padding: 6px; margin: -6px;");
    expect(style).not.toMatch(/transition: all/);

    const onFacade = new MouseEvent("mousedown", { button: 0, bubbles: true, composed: true, cancelable: true });
    element.shadowRoot!.querySelector("button")!.dispatchEvent(onFacade);
    expect(onFacade.defaultPrevented).toBe(false);
    expect(editor.selection.kind).toBe("text");

    const onGutter = new MouseEvent("mousedown", { button: 0, bubbles: true, composed: true, cancelable: true });
    element.dispatchEvent(onGutter);
    expect(onGutter.defaultPrevented).toBe(true);
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["e"] });
    expect(element.classList.contains("molat-selected")).toBe(true);
  });

  it("mid-sentence, pastes the text as it was copied", () => {
    const { el, editor } = mount({ blocks: [paragraph("p", "see ")] });
    editor.apply({ ops: [], actor: user, selectionAfter: { kind: "text", anchor: { blockId: "p", offset: 4 }, head: { blockId: "p", offset: 4 } }, addToHistory: false });
    const copied = `${VIDEO}&list=PLabc&si=xyz`;
    paste(el, copied);
    expect(editor.doc.blocks).toEqual([{ id: "p", type: "paragraph", content: [{ text: `see ${copied}` }] }]);
  });
});

describe("<molat-embed> as a block element", () => {
  it("takes attrs set before the element was defined", () => {
    const element = document.createElement("molat-embed-late") as MolatEmbed;
    (element as unknown as { attrs: Attrs }).attrs = videoAttrs();
    document.body.append(element);
    defineMolatEmbed("molat-embed-late");
    expect(element).toBeInstanceOf(MolatEmbed);
    expect(element.embed?.provider).toBe("youtube");
    expect(element.shadowRoot!.querySelector("button")).not.toBeNull();
  });

  it("keeps a playing frame when the same attrs are set again", () => {
    const element = document.createElement("molat-embed") as MolatEmbed;
    document.body.append(element);
    element.attrs = videoAttrs();
    element.activate();
    const frame = element.shadowRoot!.querySelector("iframe");
    expect(frame).not.toBeNull();
    element.attrs = { ...videoAttrs() };
    expect(element.shadowRoot!.querySelector("iframe")).toBe(frame);
  });
});

describe("DOCX export", () => {
  it("writes an embed as a link", async () => {
    const file = await exportDocx({ blocks: [paragraph("p", "before"), embed("e")] }, { blocks: [embedBlock] });
    const files = unzipSync(file);
    const xml = new TextDecoder().decode(files["word/document.xml"]);
    const rels = new TextDecoder().decode(files["word/_rels/document.xml.rels"]);
    expect(xml).toMatch(/<w:hyperlink r:id="rId\d+">.*watch\?v=dQw4w9WgXcQ.*<\/w:hyperlink>/);
    expect(rels).toContain(`Target="${VIDEO}" TargetMode="External"`);
  });
});
