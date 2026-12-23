// The caption of an image is text of the document, so every export writes it, with or without the picture.
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { defaultSchemaSpec, type Block, type Doc } from "@molat/engine";
import { fromHTML } from "../../format/src/index.ts";
import { exportDocx, exportEpub, exportOdt, exportPptx, importDocx } from "../src/index.ts";
import { parseXml, textOf } from "../src/xml.ts";
import { doc, li, p, pngDataUrl, quote, text, ul, unzipText } from "./kit.ts";
import { resolvedInWord, trackedChangeProblems } from "./word-review.ts";

const readHTML = (html: string): Doc => {
  const read = fromHTML(html, defaultSchemaSpec);
  if (!read.ok) throw new Error(read.error.message);
  return read.value;
};
const exporters = { docx: exportDocx, epub: exportEpub, odt: exportOdt, pptx: exportPptx } as const;
/** The part that holds the text, by format. */
const textPart = { docx: "word/document.xml", epub: "EPUB/chapter-1.xhtml", odt: "content.xml", pptx: "ppt/slides/slide1.xml" } as const;
const captioned = (src: string, caption: string, more: Partial<Block> = {}): Block => ({ id: `i-${caption}`, type: "image", attrs: { src, alt: null, width: 10, height: 10, caption }, ...more });
const partText = async (format: keyof typeof exporters, input: Doc): Promise<string> => {
  const parts = unzipSync(await exporters[format](input));
  return textOf(parseXml(strFromU8(parts[textPart[format]]!)));
};
const count = (whole: string, part: string) => whole.split(part).length - 1;

describe.each(["docx", "epub", "odt", "pptx"] as const)("captions in %s", (format) => {
  it.each([["shown", pngDataUrl], ["not loaded", "https://a.b/a.png"], ["refused", "javascript:alert(1)"]])("writes the caption of a figure whose picture is %s, once", async (_case, src) => {
    const read = readHTML(`<h1>T</h1><figure><img src="${src}"><figcaption>PLAINCAP</figcaption></figure><p>after</p>`);
    const written = await partText(format, read);
    expect(count(written, "PLAINCAP")).toBe(1);
    if (format !== "pptx") expect(written.indexOf("PLAINCAP")).toBeLessThan(written.indexOf("after"));
  });

  it("writes captions in list items, quotes and cells", async () => {
    const table = readHTML(`<table><tr><td>cell<figure><img src="${pngDataUrl}"><figcaption>IN-CELL</figcaption></figure></td></tr></table>`).blocks;
    const written = await partText(format, doc(ul(li(p(text("item")), captioned(pngDataUrl, "IN-ITEM"))), quote(captioned(pngDataUrl, "IN-QUOTE")), ...table));
    for (const caption of ["IN-ITEM", "IN-QUOTE", "IN-CELL"]) expect(count(written, caption), caption).toBe(1);
  });
});

it("writes the captions of images in speaker notes as text of the notes", async () => {
  const notes: Block = { id: "n", type: "notes", children: [p(text("say this")), captioned(pngDataUrl, "NOTECAP"), p(text("then that"))] };
  const parts = unzipText(await exportPptx(doc({ id: "h", type: "heading", attrs: { level: 1 }, content: [{ text: "T" }] }, p(text("body")), notes)));
  expect(textOf(parseXml(parts["ppt/notesSlides/notesSlide1.xml"]!))).toContain("say thisNOTECAPthen that");
  expect(parts["ppt/slides/slide1.xml"]).not.toContain("NOTECAP");
});

it("tracks the caption with its image in Word: new, removed and moved", async () => {
  const author = { kind: "user", id: "ann" } as const;
  const suggested = (kind: "insert" | "remove" | "move", id: string, more = {}) => ({ suggestion: { kind, suggestion: id, author, ...more } });
  const input = doc(
    p(text("start")),
    captioned(pngDataUrl, "NEW", suggested("insert", "s1")),
    p(text("one")),
    captioned(pngDataUrl, "GONE", suggested("remove", "s2")),
    { id: "place", type: "paragraph", content: [], ...suggested("remove", "s3", { moved: "i-MOVED" }) },
    p(text("two")),
    captioned(pngDataUrl, "MOVED", suggested("move", "s3", { from: "place" })),
    p(text("end")),
  );
  const file = await exportDocx(input, { suggestionsAs: "markup" });
  expect(trackedChangeProblems(file)).toEqual([]);
  const linesIn = async (isAccepting: boolean) => (await importDocx(resolvedInWord(file, isAccepting))).blocks.map((block) => (block.type === "image" ? `[image] ${String(block.attrs?.caption)}` : (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("")));
  expect(await linesIn(true)).toEqual(["start", "[image] NEW", "one", "two", "[image] MOVED", "end"]);
  expect(await linesIn(false)).toEqual(["start", "one", "[image] GONE", "[image] MOVED", "two", "end"]);
});

describe.each(["docx", "epub", "odt", "pptx"] as const)("videos, sounds and files in %s", (format) => {
  it("writes what each is, its name, size and caption once, in cells, quotes and lists too", async () => {
    const media = (type: string, attrs: Record<string, string | number>): Block => ({ id: `m-${type}`, type, attrs });
    const video = media("video_player", { src: "https://a.b/clip.mp4", caption: "TAKE-TWO" });
    const sound = media("audio_player", { src: "javascript:alert(1)", name: "Talk", caption: "PART-ONE" });
    const file = media("file_download", { src: "https://a.b/1", name: "Plan.pdf", size: 2000 });
    const cell: Block = { id: "c", type: "table_cell", children: [file] };
    const input = doc(video, quote(sound), ul(li(p(text("item")), { ...file, id: "again", attrs: { ...file.attrs, name: "Listed.pdf" } })), { id: "t", type: "table", children: [{ id: "r", type: "table_row", children: [cell] }] });
    const written = await partText(format, input);
    for (const part of ["Video: clip.mp4", "TAKE-TWO", "Audio: Talk", "PART-ONE", "File: Plan.pdf · 2 KB", "File: Listed.pdf · 2 KB"]) expect(count(written, part), part).toBe(1);
    expect(written.indexOf("Video: clip.mp4")).toBeLessThan(written.indexOf("TAKE-TWO"));
    const parts = Object.values(unzipSync(await exporters[format](input))).map((part) => strFromU8(part)).join("\n");
    expect(parts).toContain("https://a.b/clip.mp4");
    expect(parts).not.toContain("javascript:");
  });
});

it("writes a video in speaker notes as text, with its caption as a paragraph", async () => {
  const notes: Block = { id: "n", type: "notes", children: [p(text("say this")), { id: "v", type: "video_player", attrs: { src: "https://a.b/clip.mp4", caption: "NOTECAP" } }] };
  const parts = unzipText(await exportPptx(doc({ id: "h", type: "heading", attrs: { level: 1 }, content: [{ text: "T" }] }, notes)));
  expect(textOf(parseXml(parts["ppt/notesSlides/notesSlide1.xml"]!))).toContain("say thisVideo: clip.mp4NOTECAP");
});

it("tracks a video and its caption in Word when it is suggested", async () => {
  const author = { kind: "user", id: "ann" } as const;
  const video: Block = { id: "v", type: "video_player", attrs: { src: "https://a.b/clip.mp4", caption: "CAP" }, suggestion: { kind: "insert", suggestion: "s1", author } };
  const file = await exportDocx(doc(p(text("start")), video, p(text("end"))), { suggestionsAs: "markup" });
  expect(trackedChangeProblems(file)).toEqual([]);
  const linesIn = async (isAccepting: boolean) => (await importDocx(resolvedInWord(file, isAccepting))).blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));
  expect(await linesIn(true)).toEqual(["start", "Video: clip.mp4", "CAP", "end"]);
  expect(await linesIn(false)).toEqual(["start", "end"]);
});
