// What a video, a sound or a file is shown as: the address that may be opened, its name and its size.
import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { createEditor, defineBlock, isSafeMediaSrc, mediaAsText, mediaName, mediaSize, mediaSrc, type Attrs, type Block, type Doc } from "../src/index.ts";

describe("the address of a media block", () => {
  it("is http, https, blob or relative, however it is written", () => {
    for (const src of ["https://a.b/c.mp4", "http://a.b", "c.mp4", "/c.mp4", "./c?x=data:1", "blob:https://a.b/1"]) expect(isSafeMediaSrc(src), src).toBe(true);
    for (const src of ["data:image/png;base64,AAAA", " da\nta:video/mp4;base64,AAAA", "&#100;ata:image/png;base64,AAAA", "javascript:x", "java&Tab;script:x", "//a.b/c", "\\\\a.b\\c", "file:///c", "ftp://a.b", "mailto:a@b.c"]) {
      expect(isSafeMediaSrc(src), src).toBe(false);
      expect(mediaSrc({ src })).toBeNull();
    }
    for (const attrs of [undefined, {}, { src: "" }, { src: 3 }, Object.create({ src: "a" }) as Attrs]) expect(mediaSrc(attrs)).toBeNull();
  });
});

describe("the name of a media block", () => {
  it.each<[string, Attrs | undefined, string]>([
    ["is the one it was given", { src: "x.mp4", name: " Take  two.mp4 " }, "Take two.mp4"],
    ["comes from the end of its address", { src: "https://a.b/c/My%20clip.mp4?x=/y#z/w" }, "My clip.mp4"],
    ["is taken from an address that can't be decoded", { src: "/100%.pdf" }, "100%.pdf"],
    ["is empty without a path", { src: "https://a.b" }, ""],
    ["is never taken from an address that isn't opened", { src: "javascript:/x.pdf" }, ""],
    ["can't turn its extension around", { src: "x", name: "invoice\u202efdp.exe" }, "invoicefdp.exe"],
    ["can't hide its extension", { src: "x", name: `a.pdf${" ".repeat(300)}\n.exe` }, "a.pdf .exe"],
    ["can't name a folder", { src: "x", name: "..\\..//a\u0000.txt" }, ".._.._a .txt"],
    ["has no half characters or invisible ones", { src: "x", name: "a\ud800\u200b\u3164b" }, "ab"],
    ["falls back when nothing visible is left", { src: "b.mp4", name: "\u200f \u0007" }, "b.mp4"],
    ["can't leave its address by one", { src: "/..%2f..%5cx.pdf" }, ".._.._x.pdf"],
    ["is empty without attrs", undefined, ""],
  ])("%s", (_name, attrs, expected) => expect(mediaName(attrs)).toBe(expected));

  it("keeps the start and the extension of a very long one", () => {
    const name = mediaName({ src: "x", name: `${"😀".repeat(9_000)}.pdf` });
    expect([...name]).toHaveLength(200);
    expect(name).toMatch(/^😀.*….*😀\.pdf$/u);
  });
});

it("says a size in words", () => {
  expect([0, 1, 999, 1000, 1550, 999_499, 999_500, 25_400_000, 3e12, 3e18].map((size) => mediaSize({ size }))).toEqual(["0 bytes", "1 byte", "999 bytes", "1 KB", "1.6 KB", "999 KB", "1 MB", "25 MB", "3 TB", "3000000 TB"]);
  expect([{}, { size: null }, { size: -1 }, { size: "3" }, undefined].map((attrs) => mediaSize(attrs as Attrs | undefined))).toEqual(["", "", "", "", ""]);
});

it("is a line of text where nothing plays, linked only when the address can be followed", () => {
  const line = (type: string, attrs: Attrs) => mediaAsText({ id: "m", type, attrs }).content;
  expect(line("file_download", { src: "https://a.b/r.pdf", size: 2000, caption: "Signed" })).toEqual([{ text: "File: r.pdf", marks: [{ type: "link", attrs: { href: "https://a.b/r.pdf" } }] }, { text: " · 2 KB · Signed" }]);
  expect(line("video_player", { src: "blob:https://a.b/1", name: "Clip" })).toEqual([{ text: "Video: Clip" }]);
  expect(line("audio_player", { src: "javascript:x" })).toEqual([{ text: "Audio" }]);
});

describe("media blocks in the editor", () => {
  const video: Block = { id: "v", type: "video_player", attrs: { src: "a.mp4" } };
  const start = (): Doc => ({ blocks: [{ id: "p", type: "paragraph", content: [] }] });

  it.each(["video_player", "audio_player", "file_download"])("a %s goes in with its attrs, takes a caption, and each is one undo", (type) => {
    const editor = createEditor({ doc: start() });
    expect(editor.run("insertAtom", { type, attrs: { src: "a.mp4" } }).ok).toBe(true);
    const added = editor.doc.blocks.find((block) => block.type === type)!;
    expect(editor.run("setBlockAttrs", { blockId: added.id, attrs: { caption: "C", name: "N" } }).ok).toBe(true);
    editor.run("undo");
    expect(editor.doc.blocks.find((block) => block.id === added.id)?.attrs).toEqual({ src: "a.mp4" });
    editor.run("undo");
    expect(editor.doc).toEqual(start());
  });

  it("refuses attrs of the wrong kind, and a custom block of the same name", () => {
    const editor = createEditor({ doc: { blocks: [video] } });
    for (const attrs of [{ src: null }, { name: 3 }, { caption: [] }]) expect(editor.run("setBlockAttrs", { blockId: "v", attrs }).ok).toBe(false);
    for (const size of [-1, "3", Number.NaN]) expect(createEditor({ doc: { blocks: [{ ...video, type: "file_download" }] } }).run("setBlockAttrs", { blockId: "v", attrs: { size } }).ok, String(size)).toBe(false);
    expect(() => defineBlock({ type: "video_player", spec: { kind: "atom" } })).toThrow("built-in");
  });
});

it("reads the longest names and addresses within the time budget", () => {
  const long = 500_000;
  const hostile: Attrs[] = [
    { src: "x", name: "\u202e".repeat(long) }, { src: "x", name: " /".repeat(long) }, { src: "x", name: "\ud800 ".repeat(long) },
    { src: `/${"%".repeat(long)}` }, { src: `${"a:".repeat(long)}` }, { src: `/${"/?#".repeat(long)}` }, { src: "&#".repeat(long) },
  ];
  for (const attrs of hostile) expect(timeFastest(() => mediaAsText({ id: "m", type: "file_download", attrs })).ms).toBeLessThan(timeBudgetMs());
});

it("opens a document whose app has blocks of its own called video, audio and file, and lets it define them", () => {
  const doc = { blocks: [{ id: "v", type: "video", attrs: { url: "https://a.b/1" } }, { id: "f", type: "file", content: [{ text: "my words" }] }] };
  expect(createEditor({ doc }).doc).toEqual(doc);
  expect(() => defineBlock({ type: "audio", spec: { kind: "atom" } })).not.toThrow();
});
