// @vitest-environment happy-dom
import { createEditor, createSchema, defaultSchemaSpec, defineBlock, type BlockDefinition, type Doc, type Selection } from "@molat/engine";
import { afterEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import { MolatSlashMenu } from "../src/index.ts";
import { imageFileMessages, type ImageUploader } from "../src/image-upload.ts";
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

async function mountEditor(options: { assets?: ImageUploader; documentId?: string; schema?: ReturnType<typeof createSchema>; blocks?: readonly BlockDefinition[]; doc?: Doc; selection?: Selection } = {}) {
  const editor = createEditor({ ...(options.schema ? { schema: options.schema } : {}), ...(options.blocks ? { blocks: options.blocks } : {}), doc: options.doc ?? { blocks: [{ id: "p1", type: "paragraph", content: [] }, ...(options.blocks ? [{ id: "c1", type: "stamp" }] : [])] }, selection: options.selection ?? caret("p1", 0) });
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

  test("with the menu pointed at the <molat-editor> itself, an image pasted into its contenteditable text box is uploaded", async () => {
    decodesAs(30, 20);
    const upload = vi.fn(async () => ({ url: "https://cdn.example.com/e.png" }));
    const { element, editor, menu } = await mountEditor({ assets: { upload } });
    menu.surface = element;
    await settle();
    const textBox = element.querySelector<HTMLElement>(".molat-editor-surface")!;
    expect((element as HTMLElement & { view: { inputMode: string } }).view.inputMode).toBe("contenteditable");
    expect(textBox.getAttribute("contenteditable")).toBe("true");
    const event = pasteOf(textBox, { files: [png("e.png")] });
    await settle();
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(editor.doc.blocks.find((block) => block.type === "image")?.attrs).toMatchObject({ src: "https://cdn.example.com/e.png", width: 30, height: 20 });
  });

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

    const box = defineBlock({ type: "stamp", spec: { kind: "container", children: ["paragraph"] }, element: "image-test-stamp" });

    async function pasteFrom(make: () => HTMLElement, block = stamp) {
      decodesAs(8, 8);
      const upload = vi.fn(async () => ({ url: "https://cdn.example.com/p.png" }));
      const { element, editor, menu } = await mountEditor({ assets: { upload }, blocks: [block], ...(block === box ? { doc: { blocks: [{ id: "p1", type: "paragraph", content: [] }, { id: "c1", type: "stamp", children: [{ id: "p2", type: "paragraph", content: [] }] }] } } : {}) });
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
    test("an image pasted from a button around a custom block's own text is left alone", () => pasteFrom(() => document.createElement("button"), box));
  });

  test("an image pasted while an input method composes is left alone", async () => {
    decodesAs(8, 8);
    const upload = vi.fn(async () => ({ url: "https://cdn.example.com/p.png" }));
    const { element, menu } = await mountEditor({ assets: { upload } });
    const surface = element.querySelector<HTMLElement>(".molat-editor-surface")!;
    surface.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    pasteOf(surface, { files: [png()] });
    await settle();
    await settle();
    expect(upload).not.toHaveBeenCalled();
    expect(menu.isAsking).toBe(false);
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

/** A stand-in for `Image` that loads only when a test says so. */
class FakeImage {
  static made: FakeImage[] = [];
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  crossOrigin: string | null = null;
  referrerPolicy = "";
  naturalWidth = 0;
  naturalHeight = 0;
  src = "";
  constructor() {
    FakeImage.made.push(this);
  }
  loaded(width: number, height: number): void {
    this.naturalWidth = width;
    this.naturalHeight = height;
    this.onload?.();
  }
}

function stubImages(): FakeImage[] {
  FakeImage.made = [];
  vi.stubGlobal("Image", FakeImage);
  return FakeImage.made;
}

describe("the size of an image inserted from a typed link", () => {
  test("is set on the block once the picture has loaded, and the insert is still one undo step", async () => {
    const images = stubImages();
    const { editor, chooseImage, submitUrl } = await mountEditor();
    await chooseImage();
    await submitUrl("example.com/cat.png");
    // The insert did not wait for the picture.
    expect(editor.doc.blocks[0]!.attrs).toEqual({ src: "https://example.com/cat.png" });
    expect(images.map((image) => image.src)).toEqual(["https://example.com/cat.png"]);
    images[0]!.loaded(300, 200);
    await settle();
    expect(editor.doc.blocks[0]!.attrs).toEqual({ src: "https://example.com/cat.png", width: 300, height: 200 });
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.doc.blocks.some((block) => block.type === "image")).toBe(false);
  });

  test("stays unset when the picture fails to load", async () => {
    const images = stubImages();
    const { editor, chooseImage, submitUrl } = await mountEditor();
    await chooseImage();
    await submitUrl("example.com/missing.png");
    images[0]!.onerror!();
    await settle();
    expect(editor.doc.blocks[0]!.attrs).toEqual({ src: "https://example.com/missing.png" });
  });

  test("is skipped when the block was deleted while the picture loaded", async () => {
    const images = stubImages();
    const { editor, chooseImage, submitUrl } = await mountEditor();
    await chooseImage();
    await submitUrl("example.com/cat.png");
    const id = editor.doc.blocks[0]!.id;
    expect(editor.apply({ ops: [{ type: "remove_block", blockId: id }], actor: editor.actor }).ok).toBe(true);
    images[0]!.loaded(300, 200);
    await settle();
    expect(editor.doc.blocks.some((block) => block.id === id)).toBe(false);
  });

  test("is skipped when the block's address changed while the picture loaded", async () => {
    const images = stubImages();
    const { editor, chooseImage, submitUrl } = await mountEditor();
    await chooseImage();
    await submitUrl("example.com/cat.png");
    const id = editor.doc.blocks[0]!.id;
    expect(editor.apply({ ops: [{ type: "set_block", blockId: id, attrs: { src: "https://example.com/dog.png" } }], actor: editor.actor }).ok).toBe(true);
    images[0]!.loaded(300, 200);
    await settle();
    expect(editor.doc.blocks[0]!.attrs).toEqual({ src: "https://example.com/dog.png" });
  });

  test("is never read for an address that isn't safe to show", async () => {
    const images = stubImages();
    const { editor, chooseImage, submitUrl } = await mountEditor();
    await chooseImage();
    await submitUrl("javascript:alert(1)");
    expect(images).toHaveLength(0);
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph"]);
  });
});

describe("an image upload that finishes after the popover closed", () => {
  const pasteInto = (element: Element, file: File) => {
    const init = { bubbles: true, cancelable: true, composed: true };
    const event = typeof ClipboardEvent === "function" ? new ClipboardEvent("paste", init) : new Event("paste", init);
    Object.defineProperty(event, "clipboardData", { value: { files: [file], items: [], types: ["Files"], getData: () => "" } });
    element.querySelector(".molat-editor-surface")!.dispatchEvent(event);
  };
  const closePopover = async (menu: HTMLElement) => {
    (menu.querySelector("ui-popover") as HTMLElement & { api: { setOpen(open: boolean, options: { reason: string }): boolean } }).api.setOpen(false, { reason: "outside-click" });
    await settle();
  };
  /** An uploader whose uploads finish when the test says so, and which can delete. */
  function slowStore() {
    const pending: { resolve(value: { url: string }): void; reject(error: unknown): void }[] = [];
    const remove = vi.fn(async () => {});
    const uploader: ImageUploader = { upload: () => new Promise((resolve, reject) => pending.push({ resolve, reject })), remove };
    return { uploader, pending, remove };
  }
  const paragraphAt = (id: string, index = 0) => ({ type: "insert_block" as const, parentId: null, index, block: { id, type: "paragraph", content: [] } });

  test("a pasted image is inserted where it was pasted, mapped through later edits", async () => {
    decodesAs(32, 16);
    const { uploader, pending } = slowStore();
    const { editor, element, menu } = await mountEditor({ assets: uploader });
    pasteInto(element, png());
    await settle();
    await settle();
    expect(menu.isAsking).toBe(true);
    await closePopover(menu);
    expect(menu.isAsking).toBe(false);
    // The person keeps working: a paragraph goes in above and the caret moves to it.
    expect(editor.apply({ ops: [paragraphAt("p0")], actor: editor.actor, selectionAfter: caret("p0", 0) }).ok).toBe(true);
    pending[0]!.resolve({ url: "https://cdn.example.com/p.png" });
    await settle();
    await settle();
    expect(editor.doc.blocks.map((block) => block.id === "p0" || block.id === "p1" ? block.id : block.type)).toEqual(["p0", "p1", "image"]);
    expect(editor.doc.blocks[2]!.attrs).toMatchObject({ src: "https://cdn.example.com/p.png", width: 32, height: 16 });
    expect(menu.isAsking).toBe(false);
  });

  test("a pasted image whose place was deleted goes after the nearest block that is left", async () => {
    decodesAs(8, 8);
    const { uploader, pending } = slowStore();
    const { editor, element, menu } = await mountEditor({ assets: uploader });
    expect(editor.apply({ ops: [paragraphAt("p0")], actor: editor.actor, selectionAfter: caret("p1", 0) }).ok).toBe(true);
    pasteInto(element, png());
    await settle();
    await settle();
    await closePopover(menu);
    // The person adds a paragraph at the end and moves there, then the block the image was pasted into is deleted.
    expect(editor.apply({ ops: [paragraphAt("p2", 2), { type: "remove_block", blockId: "p1" }], actor: editor.actor, selectionAfter: caret("p2", 0) }).ok).toBe(true);
    pending[0]!.resolve({ url: "https://cdn.example.com/p.png" });
    await settle();
    await settle();
    expect(editor.doc.blocks.map((block) => (block.type === "image" ? "image" : block.id))).toEqual(["p0", "image", "p2"]);
  });

  test("a pasted image that fails tells the person, even though the popover had closed", async () => {
    decodesAs(8, 8);
    const { uploader, pending } = slowStore();
    const { editor, element, menu, error } = await mountEditor({ assets: uploader });
    pasteInto(element, png());
    await settle();
    await settle();
    await closePopover(menu);
    pending[0]!.reject(new Error("offline"));
    await settle();
    await settle();
    expect(menu.isAsking).toBe(true);
    expect(error().hidden).toBe(false);
    expect(error().textContent).toBe(imageFileMessages.failed);
    expect(editor.doc.blocks.map((block) => block.type)).toEqual(["paragraph"]);
  });

  test("a background failure leaves focus in the text", async () => {
    decodesAs(8, 8);
    const { uploader, pending } = slowStore();
    const { element, menu } = await mountEditor({ assets: uploader });
    const surface = element.querySelector<HTMLElement>(".molat-editor-surface")!;
    pasteInto(element, png());
    await settle();
    await settle();
    await closePopover(menu);
    surface.focus();
    expect(document.activeElement).toBe(surface);
    pending[0]!.reject(new Error("offline"));
    await settle();
    await settle();
    expect(menu.isAsking).toBe(true);
    expect(document.activeElement).toBe(surface);
  });

  test("an entry chosen while the popover shows a background failure takes the focus into its field", async () => {
    decodesAs(8, 8);
    const { uploader, pending } = slowStore();
    const { editor, element, menu, chooseImage, urlInput, error } = await mountEditor({ assets: uploader });
    pasteInto(element, png());
    await settle();
    await settle();
    await closePopover(menu);
    element.querySelector<HTMLElement>(".molat-editor-surface")!.focus();
    pending[0]!.reject(new Error("offline"));
    await settle();
    await settle();
    expect(error().hidden).toBe(false);
    await chooseImage();
    expect(document.activeElement).toBe(urlInput());
    expect(error().hidden).toBe(true);
    expect(menu.isAsking).toBe(true);
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "/" }]);
  });

  test("a background failure leaves an upload chosen in the open popover alone", async () => {
    decodesAs(8, 8);
    const { uploader, pending, remove } = slowStore();
    const { editor, element, menu, chooseImage, chooseFile, error } = await mountEditor({ assets: uploader });
    pasteInto(element, png("a.png"));
    await settle();
    await settle();
    await closePopover(menu);
    // The person clicks back into the text and opens Image from the slash menu.
    element.querySelector<HTMLElement>(".molat-editor-surface")!.focus();
    await settle();
    await chooseImage();
    await chooseFile(png("b.png"));
    expect(pending).toHaveLength(2);
    pending[0]!.reject(new Error("offline"));
    await settle();
    await settle();
    // The popover still waits for B, and shows A's failure in its error line.
    expect(menu.isAsking).toBe(true);
    expect(error().textContent).toBe(imageFileMessages.failed);
    pending[1]!.resolve({ url: "https://cdn.example.com/b.png" });
    await settle();
    await settle();
    expect(editor.doc.blocks.filter((block) => block.type === "image").map((block) => block.attrs?.src)).toEqual(["https://cdn.example.com/b.png"]);
    expect(remove).not.toHaveBeenCalled();
    expect(menu.isAsking).toBe(false);
  });

  test("a pasted image whose place can't hold an image goes after the nearest ancestor that can, in one undo step", async () => {
    decodesAs(8, 8);
    const note = defineBlock({ type: "note", spec: { kind: "container", children: ["paragraph"] } });
    const doc: Doc = {
      blocks: [
        { id: "n1", type: "note", children: [{ id: "np", type: "paragraph", content: [] }] },
        { id: "bq", type: "blockquote", children: [{ id: "p1", type: "paragraph", content: [] }] },
        { id: "p3", type: "paragraph", content: [] },
      ],
    };
    const { uploader, pending } = slowStore();
    const { editor, element, menu } = await mountEditor({ assets: uploader, blocks: [note], doc, selection: caret("p1", 0) });
    pasteInto(element, png());
    await settle();
    await settle();
    await closePopover(menu);
    // The quote it was pasted into is deleted, so the nearest block left is the paragraph inside the note, which takes no image.
    expect(editor.apply({ ops: [{ type: "remove_block", blockId: "bq" }], actor: editor.actor, selectionAfter: caret("p3", 0) }).ok).toBe(true);
    pending[0]!.resolve({ url: "https://cdn.example.com/n.png" });
    await settle();
    await settle();
    expect(editor.doc.blocks.map((block) => (block.type === "image" ? "image" : block.id))).toEqual(["n1", "image", "p3"]);
    expect(editor.doc.blocks[0]!.children!.map((block) => block.id)).toEqual(["np"]);
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.doc.blocks.map((block) => block.id)).toEqual(["n1", "p3"]);
  });

  test("a chosen file is not inserted when the popover closed first, and its upload is deleted", async () => {
    decodesAs(8, 8);
    const { uploader, pending, remove } = slowStore();
    const { editor, menu, chooseImage, chooseFile } = await mountEditor({ assets: uploader, documentId: "doc-9" });
    await chooseImage();
    await chooseFile(png());
    await closePopover(menu);
    pending[0]!.resolve({ url: "https://cdn.example.com/c.png" });
    await settle();
    await settle();
    expect(editor.doc.blocks.some((block) => block.type === "image")).toBe(false);
    expect(remove).toHaveBeenCalledWith("https://cdn.example.com/c.png", { documentId: "doc-9" });
  });

  test("a chosen file closed before it finished is left alone in a store that can't delete", async () => {
    decodesAs(8, 8);
    const pending: ((value: { url: string }) => void)[] = [];
    const { editor, menu, chooseImage, chooseFile } = await mountEditor({ assets: { upload: () => new Promise((resolve) => pending.push(resolve)) } });
    await chooseImage();
    await chooseFile(png());
    await closePopover(menu);
    pending[0]!({ url: "https://cdn.example.com/c.png" });
    await settle();
    await settle();
    expect(editor.doc.blocks.some((block) => block.type === "image")).toBe(false);
    expect(menu.isAsking).toBe(false);
  });
});
