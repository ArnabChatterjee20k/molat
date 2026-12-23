// Videos, sounds and files to download, in Markdown and HTML, ours and from elsewhere.
import { defaultSchemaSpec, type Attrs, type Block, type Doc, type SchemaSpec } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromHTML, fromMarkdown, toHTML, toMarkdown, validateDoc } from "../src/index.ts";
import { unwrap } from "./docs.ts";

const media = (type: string, attrs: Attrs): Block => ({ id: "m", type, attrs: { src: "a/clip.mp4", ...attrs } });
const after: Block = { id: "p", type: "paragraph", content: [{ text: "after" }] };
const readHTML = (html: string, schema: SchemaSpec = defaultSchemaSpec) => unwrap(fromHTML(html, schema));
const readMarkdown = (text: string, schema: SchemaSpec = defaultSchemaSpec) => unwrap(fromMarkdown(text, schema));
const types = ["video_player", "audio_player", "file_download"];
/** What a document holds: a media block as its type and attrs, text as its words. */
const shape = (doc: Doc) => doc.blocks.map((block) => (types.includes(block.type) ? [block.type, block.attrs] : [block.type, (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "?")).join("")]));

const awkward = `<b>1 & 2</b> *not* "bold" --> \\ \`c\` 'x' [l](u) {++x++}{>>s by user:a<<} | $1`;
const cases: readonly [string, Attrs][] = [
  ["an address only", {}],
  ["a name", { name: "My clip.mp4" }],
  ["the name its address ends in", { name: "clip.mp4" }],
  ["every option", { name: "My clip.mp4", caption: "Take two" }],
  ["characters HTML and Markdown read", { name: awkward, caption: awkward, src: "a.mp4?a=1&amp=2&copy;=3#`*_>x" }],
  ["an address full of underscores", { src: `https://a.b/${"_*".repeat(3_000)}.mp4` }],
  ["an empty name, and attrs from a newer version", { name: "", caption: "C", later: { a: [1] } }],
  ["odd spacing", { name: "a\nb  c", caption: "two  spaces\nand a line " }],
  ["a name that reads as another", { name: "report\u202efdp.exe" }],
  ["a name with nothing to show", { name: "\u200b" }],
  ["a long name", { name: `${"n".repeat(300)}.pdf` }],
  ["a caption of spaces", { caption: "  " }],
];

describe.each(types)("a %s reads back as it was written", (type) => {
  test.each(cases)("%s", (_name, attrs) => {
    const docs: Doc[] = [
      { blocks: [media(type, attrs), after] },
      { blocks: [{ id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [media(type, attrs), after] }] }] },
    ];
    for (const doc of docs) {
      expect(readHTML(toHTML(doc))).toEqual(doc);
      expect(readMarkdown(toMarkdown(doc, { ids: true }))).toEqual(doc);
      expect(unwrap(fromMarkdown(toMarkdown(doc, { ids: true, suggestions: "markup" }), defaultSchemaSpec, { keepReviewMarks: true }))).toEqual(doc);
      expect(shape(readMarkdown(toMarkdown(doc)))).toEqual(shape(doc));
    }
  });
});

test("a file keeps its size", () => {
  const doc = { blocks: [media("file_download", { name: "a.pdf", size: 1_234_567 }), after] };
  expect(readHTML(toHTML(doc))).toEqual(doc);
  expect(readMarkdown(toMarkdown(doc, { ids: true }))).toEqual(doc);
});

describe("how each is written", () => {
  test("Markdown has the HTML element, with a link where players aren't shown", () => {
    const write = (type: string, attrs: Attrs) => toMarkdown({ blocks: [media(type, attrs)] }).trim();
    expect(write("video_player", { name: "Take two" })).toBe(`<video src="a/clip.mp4" title="Take two" controls><a href="a/clip.mp4">Take two</a></video>`);
    expect(write("audio_player", {})).toBe(`<audio src="a/clip.mp4" controls><a href="a/clip.mp4">clip.mp4</a></audio>`);
    expect(write("file_download", { size: 10 })).toBe(`<a href="a/clip.mp4" download rel="noopener" data-attrs='{"size":10}'>clip.mp4</a>`);
  });

  test("a file is saved under a name that reads as what it is", () => {
    const doc = { blocks: [media("file_download", { name: "report\u202efdp.exe" })] };
    for (const text of [toHTML(doc), toMarkdown(doc)]) {
      expect(text).toContain(`download="reportfdp.exe"`);
      expect(text).toContain(">reportfdp.exe</a>");
    }
  });

  test("HTML has a figure for a caption, and never plays on its own", () => {
    const html = toHTML({ blocks: [media("video_player", { caption: "1 < 2" }), media("audio_player", {}), media("file_download", {})] });
    expect(html).toMatch(/^<figure><video [^>]*controls[^>]*>.*<\/video><figcaption>1 &lt; 2<\/figcaption><\/figure><audio /);
    expect(html).toMatch(/<p><a [^>]*download rel="noopener">clip.mp4<\/a><\/p>$/);
    expect(html).not.toMatch(/autoplay/i);
  });
});

describe("from elsewhere", () => {
  test.each<[string, string, unknown[]]>([
    ["a player with sources", `<video controls autoplay loop><source src="data:text/html,x"><source src="a.webm" type="video/webm"><p>No video here</p></video>`, [["video_player", { src: "a.webm" }]]],
    ["a player in a figure", `<figure class="wp-block-video"><video controls src="a.mp4"></video><figcaption>By <b>Ana</b></figcaption></figure>`, [["video_player", { src: "a.mp4", caption: "By Ana" }]]],
    ["a caption with a link", `<figure><video src="a.mp4"></video><figcaption>By <a href="https://a.b">Ana</a></figcaption></figure>`, [["video_player", { src: "a.mp4" }], ["paragraph", "By Ana"]]],
    ["a caption with something other than text in it", `<figure><audio src="a.mp3"></audio><figcaption>By <span data-atom="stamp">x</span></figcaption></figure>`, [["audio_player", { src: "a.mp3" }], ["paragraph", "By ?"]]],
    ["a second caption", `<figure><figure><a href="r.pdf" download>r.pdf</a><figcaption>Inner</figcaption></figure><figcaption>Outer</figcaption></figure>`, [["file_download", { src: "r.pdf", caption: "Inner" }], ["paragraph", "Outer"]]],
    ["a refused address with a caption", `<figure><video src="javascript:alert(1)"></video><figcaption>Kept</figcaption></figure>`, [["paragraph", "Kept"]]],
    ["a refused address in our own attrs", `<figure data-type="video_player" data-attrs='{"src":"javascript:alert(1)"}'><video src="a.mp4"></video><figcaption>Kept</figcaption></figure>`, [["paragraph", "Kept"]]],
    ["a player in a paragraph", `<p>Listen: <audio src="a.mp3" title="Talk"></audio> twice</p>`, [["paragraph", "Listen:"], ["audio_player", { src: "a.mp3", name: "Talk" }], ["paragraph", "twice"]]],
    ["a file alone", `<p> <a class="x" href="r.pdf" download="Report.pdf">Report<b>.pdf</b></a> </p>`, [["file_download", { src: "r.pdf", name: "Report.pdf" }]]],
    ["a file named by its text", `<div><a href="/f?id=3" download>The report</a></div>`, [["file_download", { src: "/f?id=3", name: "The report" }]]],
    ["a file link with nothing in it", `<p><a href="r.pdf" download="Report.pdf"></a></p>`, [["file_download", { src: "r.pdf", name: "Report.pdf" }]]],
    ["a download link with words of its own", `<p><a href="/r.pdf" download="r.pdf">Download the <b>annual</b> report</a></p>`, [["paragraph", "Download the annual report"]]],
    ["words that would not fit in a name", `<p><a href="/r.pdf" download>${"Report ".repeat(60)}and/or more</a></p>`, [["paragraph", `${"Report ".repeat(60)}and/or more`]]],
    ["a download link around a picture", `<ul><li><a href="/full.png" download="full.png"><img src="/t.png" alt="A cat"></a></li></ul><a href="/full.png" download><img src="/t.png"></a>`, [["bullet_list", ""], ["image", ""]]],
    ["a player without a usable address", `<video><source src="data:video/mp4;base64,AAAA">Your browser: <a href="/x.mp4">get the film</a></video><audio><p>No sound</p></audio>`, [["paragraph", "Your browser: get the film"], ["paragraph", "No sound"]]],
    ["a file among words", `<p>Get <a href="r.pdf" download>it</a> now</p><h2><a href="r.pdf" download>A title</a></h2>`, [["paragraph", "Get it now"], ["heading", "A title"]]],
    ["a file inside a file", `<h2><a href="r.pdf" download>A <a href="q.pdf" download>title</a></a></h2>`, [["heading", "A title"]]],
    ["an ordinary link", `<p><a href="r.pdf">it</a></p>`, [["paragraph", "it"]]],
    ["addresses that can hold a page", `<video src="data:text/html,<p>x"></video><audio src="java&#115;cript:x"></audio><p><a href="data:text/html,x" download>it</a></p><video src="//x.y/a.mp4"></video>`, [["paragraph", "it"]]],
  ])("%s", (_name, html, expected) => {
    expect(shape(readHTML(html))).toEqual(expected);
  });

  test("Markdown with a player as others write it, on one line or more", () => {
    expect(shape(readMarkdown(`# Demo\n\n<video controls width="300">\n  <source src="a.mp4">\n</video>\n\n<audio controls><source src="a.mp3"></audio>\n\nSee <a href="r.pdf" download>it</a>.`))).toEqual([["heading", "Demo"], ["video_player", { src: "a.mp4" }], ["audio_player", { src: "a.mp3" }], ["paragraph", "See it."]]);
  });

  test("a copy from the editor, whose figure says what it holds", () => {
    const figure = `<figure data-block-id="m" data-type="file_download" contenteditable="false"><a class="molat-file" href="a.pdf" download="a.pdf" target="_blank" data-attrs='{"size":5}'><svg><path d=""></path></svg><span>a.pdf</span> <span>5 bytes</span></a><figcaption>C</figcaption></figure>`;
    expect(readHTML(figure).blocks).toEqual([{ id: "m", type: "file_download", attrs: { src: "a.pdf", name: "a.pdf", size: 5, caption: "C" } }]);
  });

  test("a schema without them keeps the link", () => {
    const { video_player: _v, audio_player: _a, file_download: _f, ...blocks } = defaultSchemaSpec.blocks;
    const schema = { ...defaultSchemaSpec, blocks };
    const doc = { blocks: [media("video_player", {}), media("file_download", {})] };
    const linked = [{ type: "paragraph", content: [{ text: "clip.mp4", marks: [{ type: "link", attrs: { href: "a/clip.mp4" } }] }] }];
    expect(readMarkdown(toMarkdown(doc), schema).blocks).toMatchObject([...linked, ...linked]);
  });
});

test("an address that may not be opened is never written as a player or a link", () => {
  for (const src of ["javascript:x", "java&#115;cript:x", "data:text/html,x", "&#100;ata:text/html,x", "data:image/png;base64,AAAA", "file:///etc/x", "//x.y/z"]) {
    for (const type of types) {
      const doc = { blocks: [media(type, { src }), after] };
      for (const text of [toHTML(doc), toMarkdown(doc)]) expect(text, `${type} ${src}`).not.toMatch(/<(?:video|audio|a)\b/);
    }
  }
  expect(validateDoc({ blocks: [media("video_player", { src: "javascript:x" })] }, defaultSchemaSpec).ok).toBe(false);
});

describe("hostile input", () => {
  const count = 20_000;
  test.each<[string, "html" | "markdown", string]>([
    ["players never closed", "html", `<video src="a.mp4">`.repeat(count)],
    ["players side by side", "html", `<video src="a.mp4"></video>`.repeat(count / 2)],
    ["one player with many sources", "html", `<video>${`<source src="data:x">`.repeat(count)}</video>`],
    ["files side by side in one paragraph", "html", `<p>${`<a href="a" download>x</a>`.repeat(count / 2)}</p>`],
    ["files inside files", "html", `<a href="a" download>`.repeat(count)],
    ["a line of openers", "markdown", `<video src="a" `.repeat(count)],
    ["a line of file openers", "markdown", `<a href="a" download `.repeat(count)],
    ["a line of files", "markdown", `<a href="a" download>x</a>`.repeat(count / 4)],
    ["many lines of files", "markdown", `<a href="a" download>x</a>\n\n`.repeat(count / 10)],
    ["a line of comments", "markdown", `<a href="a" download>${"<!--".repeat(count)}-->`],
    ["a long name", "html", `<p><a href="a" download="${"\u202e / ".repeat(count)}">x</a></p>`],
  ])("%s", (_name, format, text) => {
    const { ms, value } = timeFastest(() => (format === "html" ? fromHTML(text, defaultSchemaSpec) : fromMarkdown(text, defaultSchemaSpec)));
    if (!value.ok) expect(["too_deep", "too_large"]).toContain(value.error.code);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

test("a Markdown block of an app's own type called file keeps its text", () => {
  expect(shape(readMarkdown(`<!-- block:file text {"src":"/a"} -->\nmy words\n<!-- /block:file -->\n`))).toEqual([["file", "my words"]]);
});

test("a download link keeps its words and its link in Markdown too", () => {
  const { blocks } = readMarkdown(`<a href="/r.pdf" download="r.pdf">Download the report</a>\n`);
  expect(blocks).toMatchObject([{ type: "paragraph", content: [{ text: "Download the report", marks: [{ type: "link", attrs: { href: "/r.pdf" } }] }] }]);
});

test("a bare download link keeps formatting, code and a picture that Markdown puts in it", () => {
  const link = { type: "link", attrs: { href: "/cv.pdf" } };
  const read = (line: string) => readMarkdown(`${line}\n`).blocks;
  expect(read('<a href="/cv.pdf" download>**Download my CV**</a>')).toMatchObject([{ type: "paragraph", content: [{ text: "Download my CV", marks: expect.arrayContaining([link, { type: "bold" }]) }] }]);
  expect(read('<a href="/cv.pdf" download>`cv.pdf`</a>')).toMatchObject([{ type: "paragraph", content: [{ text: "cv.pdf", marks: expect.arrayContaining([link, { type: "code" }]) }] }]);
  expect(JSON.stringify(read('<a href="/cv.pdf" download>![cat](cat.png)</a>'))).toContain('"src":"cat.png"');
  expect(read('- <a href="/cv.pdf" download>*CV*</a>')).toMatchObject([{ children: [{ children: [{ type: "paragraph", content: [{ text: "CV" }] }] }] }]);
  for (const [tag, mark] of [["b", "bold"], ["u", "underline"], ["code", "code"], ["mark", "highlight"]]) {
    const bare = `<a href="/cv.pdf" download><${tag}>CV</${tag}></a>`;
    const kept = [{ type: "paragraph", content: [{ text: "CV", marks: expect.arrayContaining([link, expect.objectContaining({ type: mark })]) }] }];
    expect(read(bare)).toMatchObject(kept);
    expect(read(`- ${bare}`)).toMatchObject([{ children: [{ children: kept }] }]);
  }
  expect(read('<a href="/cv.pdf" download>my\\_cv.pdf</a>')).toMatchObject([{ type: "paragraph", content: [{ text: "my_cv.pdf" }] }]);
  expect(read('<a href="/cv.pdf" download>my cv.pdf</a>')).toMatchObject([{ type: "file_download", attrs: { src: "/cv.pdf", name: "my cv.pdf" } }]);
  // With the name in `download`, the words are only a copy of it.
  expect(read('<a href="/cv.pdf" download="*my* `cv`.pdf">*my* `cv`.pdf</a>')).toMatchObject([{ type: "file_download", attrs: { name: "*my* `cv`.pdf" } }]);
});

test("an app's own block with the name of a media block keeps its text and blocks in HTML", () => {
  for (const own of [{ kind: "text" }, { kind: "container", children: ["paragraph"] }] as const) {
    const schema: SchemaSpec = { ...defaultSchemaSpec, blocks: { ...defaultSchemaSpec.blocks, video_player: { ...own, attrs: { src: { default: null } } } } };
    const inside = own.kind === "text" ? { content: [{ text: "my words" }] } : { children: [{ id: "p", type: "paragraph", content: [{ text: "my words" }] }] };
    const doc: Doc = { blocks: [{ id: "v", type: "video_player", attrs: { src: "/a.mp4" }, ...inside }] };
    expect(fromHTML(toHTML(doc), schema)).toEqual({ ok: true, value: doc });
  }
});

test.each(types)("a %s in a toggle, under its title or as it, reads back as it was written", (type) => {
  const title: Block = { id: "t", type: "paragraph", content: [{ text: "More" }] };
  for (const children of [[title, media(type, { name: "a.b", caption: "C" }), after], [media(type, { name: "a.b" }), after]]) {
    const doc = { blocks: [{ id: "g", type: "toggle", children }] };
    expect(readHTML(toHTML(doc))).toEqual(doc);
    expect(readMarkdown(toMarkdown(doc, { ids: true }))).toEqual(doc);
  }
});
