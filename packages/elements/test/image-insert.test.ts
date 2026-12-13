// @vitest-environment happy-dom
import { createEditor, createSchema, defaultSchemaSpec, defineBlock, type BlockDefinition } from "@molat/engine";
import { afterEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import { MolatSlashMenu } from "../src/index.ts";
import type { ImageUploader } from "../src/image-upload.ts";
import { cleanup, settle } from "./dom.ts";
import { caret } from "./editor.ts";

afterEach(async () => {
  vi.unstubAllGlobals();
  await cleanup();
});

type TriggerMenu = HTMLElement & { api: { choose(value: string): boolean } };

/** A real <molat-editor> on the engine, with a slash menu pointed at its text box. */
/** The default schema without an image block. */
function schemaWithoutImage() {
  const spec = defaultSchemaSpec;
  const blocks = Object.fromEntries(
    Object.entries(spec.blocks)
      .filter(([name]) => name !== "image")
      .map(([name, block]) => [name, "children" in block && Array.isArray(block.children) ? { ...block, children: block.children.filter((child: string) => child !== "image") } : block]),
  );
  return createSchema({ ...spec, blocks, topLevel: spec.topLevel.filter((name) => name !== "image") } as typeof spec);
}

async function mountEditor(options: { assets?: ImageUploader; documentId?: string; schema?: ReturnType<typeof createSchema>; blocks?: readonly BlockDefinition[] } = {}) {
  const editor = createEditor({ ...(options.schema ? { schema: options.schema } : {}), ...(options.blocks ? { blocks: options.blocks } : {}), doc: { blocks: [{ id: "p1", type: "paragraph", content: [] }, ...(options.blocks ? [{ id: "c1", type: "stamp" }] : [])] }, selection: caret("p1", 0) });
  const controller = Object.assign(Object.create(editor) as typeof editor, { focus: () => {} });
  const element = document.createElement("molat-editor");
  if (options.blocks) element.viewOptions = { customBlocks: options.blocks };
  const menu = document.createElement("molat-slash-menu") as MolatSlashMenu;
  document.body.append(element, menu);
  element.controller = controller;
  await settle();
  const surface = element.querySelector<HTMLElement>(".molat-editor-surface")!;
  surface.tabIndex = 0;
  menu.controller = controller;
  menu.surface = surface;
  if (options.assets) menu.assets = options.assets;
  if (options.documentId) menu.documentId = options.documentId;
  surface.focus();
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
    expect(img.style.getPropertyValue("aspect-ratio").replace(/\s/g, "")).toBe("auto640/480");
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

  test("a pasted image file is uploaded and inserted, and without an asset store no image block is made", async () => {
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
    paste(without.element.querySelector(".molat-editor-surface")!, png());
    await settle();
    expect(without.editor.doc.blocks.some((block) => block.type === "image")).toBe(false);
  });
  const pasteOf = (target: Element, clipboard: { files: File[]; text?: string }) => {
    const init = { bubbles: true, cancelable: true, composed: true };
    const event = typeof ClipboardEvent === "function" ? new ClipboardEvent("paste", init) : new Event("paste", init);
    const items = clipboard.files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file }));
    Object.defineProperty(event, "clipboardData", {
      value: { files: clipboard.files, items, types: ["Files"], getData: (type: string) => (type === "text/plain" ? (clipboard.text ?? "") : "") },
    });
    target.dispatchEvent(event);
    return event;
  };

  test("an image pasted into a schema without an image block is not uploaded", async () => {
    decodesAs(8, 8);
    const upload = vi.fn(async () => ({ url: "https://cdn.example.com/p.png" }));
    const { element, menu } = await mountEditor({ assets: { upload }, schema: schemaWithoutImage() });
    pasteOf(element.querySelector(".molat-editor-surface")!, { files: [png()] });
    await settle();
    await settle();
    expect(upload).not.toHaveBeenCalled();
    expect(menu.isAsking).toBe(false);
  });

  describe("inside a custom atom block's element", () => {
    const stamp = defineBlock({ type: "stamp", spec: { kind: "atom" }, element: "image-test-stamp" });
    customElements.get("image-test-stamp") ?? customElements.define("image-test-stamp", class extends HTMLElement {});

    async function pasteFrom(make: () => HTMLElement) {
      decodesAs(8, 8);
      const upload = vi.fn(async () => ({ url: "https://cdn.example.com/p.png" }));
      const { element, editor, menu } = await mountEditor({ assets: { upload }, blocks: [stamp] });
      const host = element.querySelector<HTMLElement>('[data-block-id="c1"]')!;
      const inner = make();
      (host.shadowRoot ?? host.attachShadow({ mode: "open" })).append(inner);
      const event = pasteOf(inner, { files: [png()] });
      await settle();
      await settle();
      expect(upload).not.toHaveBeenCalled();
      expect(menu.isAsking).toBe(false);
      expect(event.defaultPrevented).toBe(false);
      expect(editor.doc.blocks.some((block) => block.type === "image")).toBe(false);
    }

    test("an image pasted into an input in its shadow root is left to that input", () => pasteFrom(() => document.createElement("input")));
    test("an image pasted from a focused button in it is left alone", () => pasteFrom(() => document.createElement("button")));
  });

  test("a paste of text with a picture beside it pastes the text and never uploads", async () => {
    decodesAs(8, 8);
    const upload = vi.fn(async () => ({ url: "https://cdn.example.com/p.png" }));
    const { element, editor, menu } = await mountEditor({ assets: { upload } });
    pasteOf(element.querySelector(".molat-editor-surface")!, { files: [png()], text: "ab" });
    await settle();
    await settle();
    expect(upload).not.toHaveBeenCalled();
    expect(menu.isAsking).toBe(false);
    expect(editor.doc.blocks.some((block) => block.type === "image")).toBe(false);
    expect(JSON.stringify(editor.doc)).toContain("ab");
  });

  test("an image pasted while the link field has focus is uploaded and inserted", async () => {
    decodesAs(20, 10);
    const upload = vi.fn(async () => ({ url: "https://cdn.example.com/s.png" }));
    const { editor, chooseImage, urlInput, fileSection } = await mountEditor({ assets: { upload } });
    await chooseImage();
    expect(fileSection()!.querySelector("ui-file-input-dropzone")!.getAttribute("paste-target")).toBe(".molat-prompt-input");
    pasteOf(urlInput(), { files: [png("shot.png")] });
    await settle();
    await settle();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(editor.doc.blocks.some((block) => block.type === "image")).toBe(true);
  });
});
