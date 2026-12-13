// @vitest-environment happy-dom
import { createEditor } from "@molat/engine";
import { afterEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import { MolatSlashMenu } from "../src/index.ts";
import type { ImageUploader } from "../src/image-upload.ts";
import { cleanup, settle } from "./dom.ts";
import { caret } from "./fake-controller.ts";

afterEach(async () => {
  vi.unstubAllGlobals();
  await cleanup();
});

type TriggerMenu = HTMLElement & { api: { choose(value: string): boolean } };

/** A real <molat-editor> on the engine, with a slash menu pointed at its text box. */
async function mountEditor(options: { assets?: ImageUploader; documentId?: string } = {}) {
  const editor = createEditor({ doc: { blocks: [{ id: "p1", type: "paragraph", content: [] }] }, selection: caret("p1", 0) });
  const controller = Object.assign(Object.create(editor) as typeof editor, { focus: () => {} });
  const element = document.createElement("molat-editor");
  const menu = document.createElement("molat-slash-menu") as MolatSlashMenu;
  document.body.append(element, menu);
  element.controller = controller;
  await settle();
  const surface = element.querySelector<HTMLElement>(".molat-editor-surface")!;
  menu.controller = controller;
  menu.surface = surface;
  if (options.assets) menu.assets = options.assets;
  if (options.documentId) menu.documentId = options.documentId;
  await settle();
  const chooseImage = async () => {
    editor.run("insertText", { text: "/" });
    await settle();
    expect((menu.querySelector("ui-trigger-menu") as TriggerMenu).api.choose("image")).toBe(true);
    await settle();
  };
  const content = () => document.querySelector<HTMLElement>(".molat-slash-prompt-content")!;
  const urlInput = () => content().querySelector<HTMLInputElement>(".molat-prompt-input")!;
  const error = () => content().querySelector<HTMLElement>(".molat-prompt-error")!;
  const fileSection = () => content().querySelector<HTMLElement>(".molat-image-file");
  const submitUrl = async (value: string) => {
    urlInput().value = value;
    content().querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();
  };
  const chooseFile = async (file: File) => {
    fileSection()!.querySelector("ui-file-input")!.dispatchEvent(new CustomEvent("valuechange", { detail: { value: [file] }, bubbles: true }));
    await settle();
    await settle();
  };
  return { editor, element, menu, chooseImage, content, urlInput, error, fileSection, submitUrl, chooseFile };
}

const png = (name = "cat.png") => new File([new Uint8Array(8)], name, { type: "image/png" });

function decodesAs(width: number, height: number): void {
  vi.stubGlobal("createImageBitmap", async () => ({ width, height, close() {} }));
}

describe("image popover on a <molat-editor>", () => {
  test("a typed link inserts an image block", async () => {
    const { editor, chooseImage, submitUrl } = await mountEditor();
    await chooseImage();
    await submitUrl("example.com/cat.png");
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["image", "paragraph"]);
    expect(editor.doc.blocks[0]!.attrs).toMatchObject({ src: "https://example.com/cat.png" });
  });

  test.each(["javascript:alert(1)", "javascript&#58;alert(1)", "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="])("a link of %j is refused with a message and nothing is inserted", async (typed) => {
    const { editor, chooseImage, submitUrl, error } = await mountEditor();
    await chooseImage();
    await submitUrl(typed);
    expect(error().hidden).toBe(false);
    expect(error().textContent).toMatch(/image link/i);
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph"]);
  });

  test("without an asset store the file option is hidden", async () => {
    const { chooseImage, fileSection } = await mountEditor();
    await chooseImage();
    expect(fileSection()?.hidden ?? true).toBe(true);
  });

  test("with an asset store the file option is shown, and takes image types up to the size cap", async () => {
    const { chooseImage, fileSection } = await mountEditor({ assets: { upload: async () => ({ url: "https://cdn.example.com/a.png" }) } });
    await chooseImage();
    expect(fileSection()!.hidden).toBe(false);
    const input = fileSection()!.querySelector("ui-file-input")!;
    expect(input.getAttribute("accept")).toBe("image/png,image/jpeg,image/gif,image/webp,image/avif");
    expect(input.getAttribute("max-size")).toBe(String(10 * 1024 * 1024));
  });

  test("a chosen file is uploaded and inserted with its size", async () => {
    decodesAs(640, 480);
    const upload = vi.fn(async () => ({ url: "https://cdn.example.com/cat.png" }));
    const { editor, element, menu, chooseImage, chooseFile } = await mountEditor({ assets: { upload }, documentId: "doc-1" });
    await chooseImage();
    await chooseFile(png());
    expect(upload).toHaveBeenCalledWith(expect.any(File), { documentId: "doc-1", name: "cat.png" });
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["image", "paragraph"]);
    expect(editor.doc.blocks[0]!.attrs).toMatchObject({ src: "https://cdn.example.com/cat.png", width: 640, height: 480 });
    expect(menu.isAsking).toBe(false);
    // The image's space is reserved before it loads: its size and aspect ratio are on the <img>.
    const img = element.querySelector<HTMLImageElement>("figure img")!;
    expect(img.getAttribute("width")).toBe("640");
    expect(img.getAttribute("height")).toBe("480");
    expect(img.style.getPropertyValue("aspect-ratio").replace(/\s/g, "")).toBe("640/480");
  });

  test("a file that is not an image type is refused before upload", async () => {
    const upload = vi.fn(async () => ({ url: "https://cdn.example.com/x" }));
    const { editor, chooseImage, chooseFile, error } = await mountEditor({ assets: { upload } });
    await chooseImage();
    await chooseFile(new File([new Uint8Array(8)], "page.html", { type: "text/html" }));
    expect(upload).not.toHaveBeenCalled();
    expect(error().hidden).toBe(false);
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph"]);
  });

  test("an upload that fails keeps the popover open with a message and inserts nothing", async () => {
    decodesAs(10, 10);
    const { editor, menu, chooseImage, chooseFile, error } = await mountEditor({
      assets: {
        upload: async () => {
          throw new Error("offline");
        },
      },
    });
    await chooseImage();
    await chooseFile(png());
    expect(menu.isAsking).toBe(true);
    expect(error().hidden).toBe(false);
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph"]);
  });

  test("an address the store returns that can't be shown is not inserted", async () => {
    decodesAs(10, 10);
    const { editor, chooseImage, chooseFile, error } = await mountEditor({ assets: { upload: async () => ({ url: "javascript:alert(1)" }) } });
    await chooseImage();
    await chooseFile(png());
    expect(error().hidden).toBe(false);
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph"]);
  });

  test("a pasted image file is uploaded and inserted, and one is ignored without an asset store", async () => {
    decodesAs(32, 16);
    const upload = vi.fn(async () => ({ url: "https://cdn.example.com/p.png" }));
    const withStore = await mountEditor({ assets: { upload } });
    const paste = (surface: Element, file: File) => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { files: [file], items: [], getData: () => "", types: ["Files"] } });
      surface.dispatchEvent(event);
      return event;
    };
    const event = paste(withStore.element.querySelector(".molat-editor-surface")!, png("p.png"));
    await settle();
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(withStore.editor.doc.blocks.some((block) => block.type === "image")).toBe(true);
    expect(upload).toHaveBeenCalledTimes(1);
    await cleanup();
    const without = await mountEditor();
    const ignored = paste(without.element.querySelector(".molat-editor-surface")!, png());
    await settle();
    expect(ignored.defaultPrevented).toBe(false);
    expect(without.editor.doc.blocks.some((block) => block.type === "image")).toBe(false);
  });
});
