// @vitest-environment happy-dom
// Videos, sounds and files on the real engine: put in from the slash menu by link or upload, and changed from their menu.
import { createEditor, type Attrs, type Block, type Editor } from "@molat/engine";
import { afterEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import { slashChoices } from "../src/block-choices.ts";
import { fileRules, mediaRules } from "../src/file-rules.ts";
import { uploadFile, type ImageUploader } from "../src/image-upload.ts";
import type { MolatBlockMenu, MolatEditor, MolatSlashMenu } from "../src/index.ts";
import { cleanup, settle } from "./dom.ts";

afterEach(cleanup);

type TriggerMenu = HTMLElement & { api: { choose(value: string): boolean; setOpen(open: boolean): boolean } };
const types = ["video_player", "audio_player", "file_download"] as const;
const fileOf = (name: string, type: string, size = 5) => new File([new Uint8Array(size)], name, { type });

async function page(blocks: Block[], assets: ImageUploader | null = null) {
  const editor = createEditor({ doc: { blocks } });
  const root = document.createElement("div");
  root.innerHTML = `<molat-editor></molat-editor><molat-block-menu></molat-block-menu><molat-slash-menu></molat-slash-menu>`;
  document.body.append(root);
  const element = root.querySelector<MolatEditor>("molat-editor")!;
  const menu = root.querySelector<MolatBlockMenu>("molat-block-menu")!;
  const slashMenu = root.querySelector<MolatSlashMenu>("molat-slash-menu")!;
  element.controller = editor;
  slashMenu.surface = element;
  slashMenu.assets = assets;
  slashMenu.documentId = "doc-1";
  menu.controller = editor;
  slashMenu.controller = editor;
  await settle();
  element.view!.focus();
  return { editor, element, menu, slashMenu, field: () => document.querySelector<HTMLInputElement>(".molat-slash-prompt-content:not(.molat-image-alt) .molat-prompt-input")!, error: () => document.querySelector(".molat-prompt-error")!.textContent };
}

/** Types "/", picks the block of `type`, and waits for the field that asks for its file. */
async function ask({ editor, slashMenu }: { editor: Editor; slashMenu: MolatSlashMenu }, type: string) {
  editor.run("insertText", { text: "/" });
  await settle();
  const menu = slashMenu.querySelector("ui-trigger-menu") as TriggerMenu;
  menu.api.setOpen(true);
  await settle();
  expect(menu.api.choose(type)).toBe(true);
  await settle();
}
const submit = async (field: HTMLInputElement, value: string) => {
  field.value = value;
  field.form!.requestSubmit();
  await settle();
};
const empty: Block = { id: "p", type: "paragraph", content: [] };
const mediaIn = (editor: Editor) => editor.doc.blocks.filter((block) => (types as readonly string[]).includes(block.type)).map((block) => [block.type, block.attrs]);

describe.each(types)("a %s from the slash menu", (type) => {
  test("goes in by link, with https:// added, in one undo step", async () => {
    const at = await page([empty]);
    await ask(at, type);
    expect(at.slashMenu.isAsking).toBe(true);
    expect(document.querySelector<HTMLElement>(".molat-image-file")!.hidden).toBe(true);
    await submit(at.field(), "example.com/a%20b.mp4");
    expect(mediaIn(at.editor)).toEqual([[type, { src: "https://example.com/a%20b.mp4" }]]);
    at.editor.run("undo");
    expect(mediaIn(at.editor)).toEqual([]);
  });

  test.each(["javascript:alert(1)", "java&#115;cript:x", "data:text/html,x", "data:image/png;base64,AAAA", "a b.mp4", "file:///x"])("refuses %s and says why", async (address) => {
    const at = await page([empty]);
    await ask(at, type);
    await submit(at.field(), address);
    expect(at.error()).not.toBe("");
    expect(at.slashMenu.isAsking).toBe(true);
    expect(mediaIn(at.editor)).toEqual([]);
  });
});

describe("uploading", () => {
  test.each([
    ["video_player", "clip.mp4", "video/mp4", {}],
    ["audio_player", "talk.mp3", "audio/mpeg", {}],
    ["file_download", "report.pdf", "", { size: 5 }],
  ] as const)("a %s puts it in with its name", async (type, name, fileType, more) => {
    const upload = vi.fn(async () => ({ url: "/assets/1" }));
    const at = await page([empty], { upload });
    await ask(at, type);
    const input = document.querySelector("ui-file-input")!;
    expect(document.querySelector(".molat-image-choose")!.textContent).toBe(fileRules.get(type)!.uploadLabel);
    expect(input.getAttribute("accept")).toBe(type === "file_download" ? null : `${type.replace("_player", "")}/*`);
    const file = fileOf(name, fileType);
    input.dispatchEvent(new CustomEvent("valuechange", { detail: { value: [file] } }));
    await vi.waitFor(() => expect(mediaIn(at.editor)).toEqual([[type, { src: "/assets/1", name, ...more }]]));
    expect(upload).toHaveBeenCalledWith(file, { documentId: "doc-1", name, kind: type.split("_").find((word) => /video|audio|file/.test(word)) });
    await settle();
    expect(at.slashMenu.isAsking).toBe(false);
  });

  test("says why a file isn't taken", async () => {
    const run = (type: "video_player" | "audio_player" | "file_download", file: File, upload: () => Promise<{ url: string }>) => uploadFile({ upload }, "d", file, type, mediaRules[type]);
    const never = vi.fn(async () => ({ url: "/a" }));
    expect(await run("video_player", fileOf("a.png", "image/png"), never)).toEqual({ ok: false, message: "Choose a video." });
    const big = fileOf("a.mp4", "video/mp4");
    Object.defineProperty(big, "size", { value: 100 * 1024 * 1024 + 1 });
    expect(await run("video_player", big, never)).toEqual({ ok: false, message: "That video is over 100 MB. Choose a smaller one." });
    expect(never).not.toHaveBeenCalled();
    const audio = fileOf("a.mp3", "audio/mpeg");
    for (const [thrown, message] of [["invalid", "That kind of audio file can't be uploaded here. Try another one."], ["too-large", "The server refused that audio file as too large. Choose a smaller one."], ["offline", "Couldn't upload that audio file. Try again."]]) {
      expect(await run("audio_player", audio, () => Promise.reject({ kind: thrown }))).toEqual({ ok: false, message });
    }
    for (const url of ["data:text/html,x", "javascript:x", "//a.b/c", "/a&#58;b/../&#106;avascript:", 3 as never]) {
      const result = await run("file_download", fileOf("a", ""), async () => ({ url }));
      if (typeof url === "string" && url.startsWith("/a")) continue;
      expect(result).toMatchObject({ ok: false });
    }
  });

  test("the menu lists all three after Image", () => {
    const values = slashChoices.map((choice) => choice.value);
    expect(values.slice(values.indexOf("image"), values.indexOf("image") + 4)).toEqual(["image", ...types]);
  });
});

describe("the options of a media block", () => {
  async function selected(type: string, attrs: Attrs = {}, assets: ImageUploader | null = null) {
    const at = await page([{ id: "m", type, attrs: { src: "a.mp4", name: "A", ...attrs } }, { ...empty, content: [{ text: "x" }] }], assets);
    at.editor.apply({ ops: [], actor: at.editor.actor, selectionAfter: { kind: "blocks", blockIds: ["m"] }, addToHistory: false });
    await settle();
    await vi.waitFor(() => expect(at.menu.querySelector(".molat-image-tools")).not.toBeNull());
    const entries = () => [...document.querySelectorAll<HTMLElement>("ui-menu-item")];
    const choose = async (label: string) => {
      at.menu.focusFloatingMenu();
      await settle();
      entries().find((item) => item.textContent!.trim() === label)!.click();
      await settle();
    };
    return { ...at, entries, choose, attrs: () => at.editor.doc.blocks.find((block) => block.id === "m")?.attrs };
  }

  test.each([
    ["video_player", ["Play or pause", "Add caption", "Replace", "Remove video"]],
    ["audio_player", ["Play or pause", "Add caption", "Replace", "Remove audio"]],
    ["file_download", ["Download", "Rename", "Add caption", "Replace", "Remove file"]],
  ])("a %s has its own", async (type, labels) => {
    const { menu, entries } = await selected(type);
    menu.focusFloatingMenu();
    await settle();
    expect(entries().filter((item) => !item.hidden).map((item) => item.textContent!.trim())).toEqual(labels);
    expect(document.querySelectorAll("ui-menu-radio-item")).toHaveLength(0);
    expect(menu.querySelector<HTMLElement>(".molat-image-frame")!.hidden).toBe(true);
  });

  test("a caption, and removing it, are one undo step each", async () => {
    const { menu, choose, attrs, editor } = await selected("audio_player");
    await choose("Add caption");
    const field = menu.querySelector("textarea")!;
    expect(field.hidden).toBe(false);
    field.value = "Part one";
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(attrs()).toEqual({ src: "a.mp4", name: "A", caption: "Part one" });
    editor.run("undo");
    expect(attrs()).toEqual({ src: "a.mp4", name: "A" });
    await choose("Remove audio");
    expect(attrs()).toBeUndefined();
    editor.run("undo");
    expect(attrs()).toEqual({ src: "a.mp4", name: "A" });
  });

  test("a file is renamed, and is named by its address again when the field is emptied", async () => {
    const { menu, choose, attrs } = await selected("file_download", { size: 3 });
    const input = () => document.querySelector<HTMLInputElement>(".molat-image-alt input")!;
    await choose("Rename");
    expect(input().value).toBe("A");
    expect(input().getAttribute("aria-label")).toBe("File name");
    input().value = "Report.pdf";
    input().form!.requestSubmit();
    expect(attrs()).toEqual({ src: "a.mp4", name: "Report.pdf", size: 3 });
    await settle();
    await choose("Rename");
    input().value = " ";
    input().form!.requestSubmit();
    expect(attrs()).toEqual({ src: "a.mp4", size: 3 });
    expect(menu.isConnected).toBe(true);
  });

  test("playing starts and stops it", async () => {
    const { element, choose } = await selected("video_player");
    const video = element.querySelector("video")!;
    const calls: string[] = [];
    let isPaused = true;
    Object.defineProperty(video, "paused", { get: () => isPaused });
    video.play = () => (calls.push("play"), (isPaused = false), Promise.reject(new Error("can't")));
    video.pause = () => void (calls.push("pause"), (isPaused = true));
    await choose("Play or pause");
    await choose("Play or pause");
    expect(calls).toEqual(["play", "pause"]);
  });

  test("another file takes its place, with nothing left of the one before but the caption", async () => {
    const at = await selected("file_download", { size: 9, caption: "C" }, { upload: async () => ({ url: "/assets/2" }) });
    await at.choose("Replace");
    await submit(at.field(), "https://example.com/b.pdf");
    expect(at.attrs()).toEqual({ src: "https://example.com/b.pdf", caption: "C" });
    await at.choose("Replace");
    document.querySelector("ui-file-input")!.dispatchEvent(new CustomEvent("valuechange", { detail: { value: [fileOf("c.zip", "")] } }));
    await vi.waitFor(() => expect(at.attrs()).toEqual({ src: "/assets/2", caption: "C", name: "c.zip", size: 5 }));
    at.editor.run("undo");
    expect(at.attrs()).toEqual({ src: "https://example.com/b.pdf", caption: "C" });
  });

  test("a file whose replacement was still uploading when it was removed says so", async () => {
    let finish = (_: { url: string }) => {};
    const at = await selected("file_download", {}, { upload: () => new Promise((resolve) => (finish = resolve)) });
    await at.choose("Replace");
    document.querySelector("ui-file-input")!.dispatchEvent(new CustomEvent("valuechange", { detail: { value: [fileOf("c.zip", "")] } }));
    await settle();
    at.editor.apply({ ops: [{ type: "remove_block", blockId: "m" }], actor: { kind: "user", id: "ben" } });
    finish({ url: "/assets/2" });
    await vi.waitFor(() => expect(document.body.textContent).toContain("What this was going to replace has been removed."));
    expect(at.editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph"]);
  });
});
