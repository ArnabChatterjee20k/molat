// @vitest-environment happy-dom
// Reading blocks from the clipboard, where any page can put anything.
import { createEditor, createSchema, defaultSchemaSpec, type Block } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { BLOCKS_TYPE, readBlocks, writeBlocks } from "../src/copied-blocks.ts";
import { mountView, type ViewOptions } from "../src/index.ts";

afterEach(() => document.body.replaceChildren());

const HERE = "https://docs.example/a/b";
const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const linked = (href: string): Block => ({ id: "l", type: "paragraph", content: [{ text: "x", marks: [{ type: "link", attrs: { href } }] }] });
const image = (src: string): Block => ({ id: "i", type: "image", attrs: { src } });
const read = (blocks: unknown, page = HERE) => readBlocks(JSON.stringify({ version: 1, page, blocks }), HERE, defaultSchemaSpec);

describe("blocks read from the clipboard", () => {
  it("are what was written", () => {
    const blocks: Block[] = [p("a", "one"), { id: "u", type: "newer", extra: { a: 1 }, children: [linked("/x"), image("/y.png")] }];
    expect(readBlocks(writeBlocks(blocks, HERE)!, HERE, defaultSchemaSpec)).toEqual(blocks);
  });

  it("have no links or images with an unsafe address, at any depth", () => {
    for (const address of ["javascript:alert(1)", "java&#115;cript:alert(1)", " JAVASCRIPT:x", "vbscript:x"]) {
      expect(read([p("a", "x"), { id: "q", type: "blockquote", children: [linked(address), image(address)] }]), address).toEqual([p("a", "x"), { id: "q", type: "blockquote", children: [{ id: "l", type: "paragraph", content: [{ text: "x", marks: [] }] }] }]);
    }
  });

  it("from another site have whole addresses, so they still lead there", () => {
    const page = "https://other.example/docs/one";
    expect(read([linked("../two"), image("/a.png"), linked("https://x.example/")], page)).toEqual([linked("https://other.example/two"), image("https://other.example/a.png"), linked("https://x.example/")]);
    expect(read([linked("two")], "javascript:alert(1)")).toEqual([linked("two")]);
  });

  it("treat a video, a sound and a file as an image", () => {
    const media = (src: string): Block[] => ["video_player", "audio_player", "file_download"].map((type) => ({ id: type, type, attrs: { src, name: "N" } }));
    expect(read([p("a", "x"), ...media("javascript:alert(1)"), ...media("data:text/html,x")])).toEqual([p("a", "x")]);
    expect(read(media("/a.mp4"), "https://other.example/docs/one")).toEqual(media("https://other.example/a.mp4"));
    expect(read(media("/a.mp4"))).toEqual(media("/a.mp4"));
  });

  it("are null when they can't be read as blocks", () => {
    const deep = (levels: number): Block => (levels === 0 ? p("a", "x") : { id: `q${levels}`, type: "blockquote", children: [deep(levels - 1)] });
    for (const blocks of [[], {}, null, [1], [null], [[]], [{ ...p("a", ""), content: [1] }], [deep(40)], Array(30_001).fill(p("a", "x"))]) expect(read(blocks)).toBeNull();
    for (const text of ["", "{", "[]", "null", '{"version":2,"blocks":[{}]}']) expect(readBlocks(text, HERE, defaultSchemaSpec)).toBeNull();
  });

  it("are null when they hold a standard block, mark or atom this editor leaves out, but not for a type nobody knows", () => {
    const { heading: _h, ...blocks } = defaultSchemaSpec.blocks;
    const { bold: _b, ...marks } = defaultSchemaSpec.marks;
    const { mention: _m, ...atoms } = defaultSchemaSpec.atoms;
    const plain = { ...defaultSchemaSpec, blocks, marks, atoms };
    const readPlain = (block: unknown) => readBlocks(JSON.stringify({ version: 1, page: HERE, blocks: [block] }), HERE, plain);
    expect(readPlain({ id: "h", type: "heading", content: [] })).toBeNull();
    expect(readPlain({ ...p("a", ""), content: [{ text: "x", marks: [{ type: "bold" }] }] })).toBeNull();
    expect(readPlain({ ...p("a", ""), content: [{ type: "mention" }] })).toBeNull();
    expect(readPlain({ id: "n", type: "constructor", content: [] })).not.toBeNull();
  });
});

function editorAt(blocks: Block[]) {
  const at = { blockId: blocks[0]!.id, offset: 0 };
  return createEditor({ doc: { blocks }, selection: { kind: "text", anchor: at, head: at } });
}

describe("pasting blocks from the clipboard", () => {
  function pasteInto(data: Record<string, string>, blocks: Block[] = [p("empty", "")], options: ViewOptions = {}, editor = editorAt(blocks)) {
    const el = document.createElement("div");
    document.body.append(el);
    const view = mountView(el, editor, { input: "contenteditable", schema: defaultSchemaSpec, ...options });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => data[type] ?? "" } });
    el.dispatchEvent(event);
    view.destroy();
    return editor;
  }
  const onClipboard = (blocks: unknown) => ({ [BLOCKS_TYPE]: JSON.stringify({ version: 1, page: HERE, blocks }), "text/html": "<p>html</p>", "text/plain": "plain" });
  const readPastedHtml = () => [p("h", "html")];
  const textsOf = (editor: ReturnType<typeof pasteInto>) => editor.doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));

  it("comes before the HTML, which is pasted when the blocks are broken", () => {
    expect(textsOf(pasteInto(onClipboard([p("a", "one"), p("b", "two")]), undefined, { readPastedHtml }))).toEqual(["one", "two"]);
    const broken = [[{ id: "a", type: "paragraph", content: "x" }], [{ id: "a" }], [{ id: "a", type: "heading", attrs: { level: 99 }, content: [] }, p("b", "")], [{ id: "a", type: "newer", content: [], children: [] }], [{ id: "a", type: "newer", extra: 5 }]];
    for (const blocks of broken) expect(textsOf(pasteInto(onClipboard(blocks), undefined, { readPastedHtml })), JSON.stringify(blocks)).toEqual(["html"]);
  });

  it("takes the HTML while suggesting when a block isn't known here, which says that something was there", () => {
    const paste = (isSuggesting: boolean) => {
      const editor = editorAt([p("empty", "")]);
      if (isSuggesting) editor.run("setSuggesting", { on: true });
      return textsOf(pasteInto(onClipboard([p("a", "one"), { id: "u", type: "newer", content: [] }, p("b", "two")]), undefined, { readPastedHtml }, editor));
    };
    expect(paste(true).filter((text) => text)).toEqual(["html"]);
    expect(paste(false)).toEqual(["one", "", "two"]);
  });

  it("goes through an app's own paste command first", () => {
    const run = vi.fn(() => ({ ok: true }) as const);
    const at = { blockId: "empty", offset: 0 };
    const editor = createEditor({ doc: { blocks: [p("empty", "")] }, selection: { kind: "text", anchor: at, head: at } });
    const controller = new Proxy(editor, { get: (target, name) => (name === "can" ? () => true : name === "run" ? run : Reflect.get(target, name, target)) });
    const el = document.createElement("div");
    document.body.append(el);
    const view = mountView(el, controller, { input: "contenteditable", schema: defaultSchemaSpec });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    const data = onClipboard([p("a", "one"), p("b", "two")]);
    Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => (data as Record<string, string>)[type] ?? "" } });
    el.dispatchEvent(event);
    expect(run.mock.calls).toEqual([["paste", { html: "<p>html</p>", text: "plain" }]]);
    view.destroy();
  });

  it("takes linear time on the worst clipboards it reads or refuses", () => {
    const block = '{"id":"a","type":"newer","children":[';
    const clipboards = {
      "open lists": "[".repeat(3_000_000),
      "nested lists": `{"version":1,"blocks":[{"id":"a","type":"newer","attrs":{"a":${"[".repeat(400_000)}${"]".repeat(400_000)}}}]}`,
      "nested blocks": `{"version":1,"blocks":[${block.repeat(40_000)}${"]}".repeat(40_000)}]}`,
      "many empty blocks": `{"version":1,"blocks":[${Array(1_000_000).fill("{}").join(",")}]}`,
      "many marks": `{"version":1,"blocks":[{"id":"a","type":"paragraph","content":[{"text":"x","marks":[${Array(100_000).fill('{"type":"link","attrs":{"href":"a:&#58;b"}}').join(",")}]}]}]}`,
    };
    for (const [name, written] of Object.entries(clipboards)) {
      const { ms } = timeFastest(() => pasteInto({ [BLOCKS_TYPE]: written, "text/plain": "t" }));
      expect(ms, name).toBeLessThan(timeBudgetMs());
    }
  });

  it("reads and inserts 10,000 blocks, each with a link to make whole, within the budget", () => {
    const written = JSON.stringify({ version: 1, page: "https://other.example/", blocks: Array.from({ length: 10_000 }, (_, i) => linked(`/${i}`)) });
    const at = { blockId: "empty", offset: 0 };
    const { ms, value } = timeFastest(() => {
      const editor = createEditor({ doc: { blocks: [p("empty", "")] }, selection: { kind: "text", anchor: at, head: at } });
      return editor.run("insertContent", { blocks: readBlocks(written, HERE, defaultSchemaSpec)!, isCopied: true });
    });
    expect(value).toEqual({ ok: true });
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("cutting a block the schema doesn't know", () => {
  /** Selects from "one" to "two" around the block, cuts, and says which blocks are left. */
  function typesAfterCut(unknown: Block, schema = defaultSchemaSpec): string[] {
    const editor = createEditor({ doc: { blocks: [p("a", "one"), unknown, p("b", "two")] }, schema: createSchema(schema) });
    const el = document.createElement("div");
    document.body.append(el);
    const view = mountView(el, editor, { input: "contenteditable", schema });
    const textIn = (id: string) => document.createTreeWalker(el.querySelector(`[data-block-id="${id}"]`)!, NodeFilter.SHOW_TEXT).nextNode()!;
    document.getSelection()!.setBaseAndExtent(textIn("a"), 0, textIn("b"), 3);
    const event = new Event("cut", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { setData: () => {} } });
    el.dispatchEvent(event);
    view.destroy();
    return editor.doc.blocks.map(({ type }) => type);
  }

  it("removes it only when a paste can bring it back", () => {
    const deep = (levels: number): Block => (levels === 0 ? p("in", "x") : { id: `q${levels}`, type: "newer", children: [deep(levels - 1)] });
    expect(typesAfterCut(deep(3))).toEqual(["paragraph"]);
    expect(typesAfterCut(deep(35))).toContain("newer");
    const withHeadings = Object.entries(defaultSchemaSpec.blocks);
    const blocks = Object.fromEntries(withHeadings.filter(([type]) => type !== "heading").map(([type, spec]) => [type, spec.children ? { ...spec, children: spec.children.filter((child) => child !== "heading") } : spec]));
    expect(typesAfterCut({ id: "h", type: "heading", content: [{ text: "x" }] }, { ...defaultSchemaSpec, blocks, topLevel: defaultSchemaSpec.topLevel?.filter((type) => type !== "heading") })).toContain("heading");
  });
});
