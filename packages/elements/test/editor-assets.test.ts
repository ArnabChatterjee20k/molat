// @vitest-environment happy-dom
// `assets` and `documentId` set once on <molat-editor> reach the slash menu pointed at it.
import { createEditor } from "@molat/engine";
import { afterEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import { MolatEditor, MolatSlashMenu } from "../src/index.ts";
import type { ImageUploader } from "../src/image-upload.ts";
import { cleanup, settle } from "./dom.ts";
import { caret } from "./editor.ts";

afterEach(async () => {
  vi.unstubAllGlobals();
  await cleanup();
});

type TriggerMenu = HTMLElement & { api: { choose(value: string): boolean } };

/** A <molat-editor> and a slash menu pointed at it. The menu gets no `assets` of its own. */
async function mountPair(setUp: (element: MolatEditor, menu: MolatSlashMenu) => void = () => {}) {
  const editor = createEditor({ doc: { blocks: [{ id: "p1", type: "paragraph", content: [] }] }, selection: caret("p1", 0) });
  const controller = Object.assign(Object.create(editor) as typeof editor, { focus: () => {} });
  const element = document.createElement("molat-editor") as MolatEditor;
  const menu = document.createElement("molat-slash-menu") as MolatSlashMenu;
  document.body.append(element, menu);
  element.controller = controller;
  await settle();
  const surface = element.querySelector<HTMLElement>(".molat-editor-surface")!;
  surface.tabIndex = 0;
  menu.controller = controller;
  menu.surface = surface;
  setUp(element, menu);
  surface.focus();
  await settle();
  const chooseImage = async () => {
    editor.run("insertText", { text: "/" });
    await settle();
    expect((menu.querySelector("ui-trigger-menu") as TriggerMenu).api.choose("image")).toBe(true);
    await settle();
  };
  const fileSection = () => document.querySelector<HTMLElement>(".molat-slash-prompt-content .molat-image-file");
  return { editor, element, menu, surface, chooseImage, fileSection };
}

const png = (name = "cat.png") => new File([new Uint8Array(8)], name, { type: "image/png" });
const decodesAs = (width: number, height: number) => vi.stubGlobal("createImageBitmap", async () => ({ width, height, close() {} }));
const store = (url = "https://cdn.example.com/a.png") => ({ upload: vi.fn(async (_file: Blob, _context: { readonly documentId: string; readonly name: string }) => ({ url })) });

describe("assets on <molat-editor>", () => {
  test("with a store on the editor, the Image popover shows the file option", async () => {
    const { chooseImage, fileSection } = await mountPair((element) => {
      element.assets = store();
    });
    await chooseImage();
    expect(fileSection()!.hidden).toBe(false);
  });

  test("without one, the file option stays hidden", async () => {
    const { chooseImage, fileSection } = await mountPair();
    await chooseImage();
    expect(fileSection()?.hidden ?? true).toBe(true);
  });

  test("a store set on the editor after the menu was set up is used, and null takes it away", async () => {
    const { element, chooseImage, fileSection } = await mountPair();
    element.assets = store();
    await chooseImage();
    expect(fileSection()!.hidden).toBe(false);
    element.assets = null;
    expect(element.assets).toBeNull();
  });

  test("a chosen file is uploaded to the editor's store with the editor's document id", async () => {
    decodesAs(640, 480);
    const assets = store("https://cdn.example.com/cat.png");
    const { editor, chooseImage, fileSection } = await mountPair((element) => {
      element.assets = assets;
      element.documentId = "doc-7";
    });
    await chooseImage();
    fileSection()!.querySelector("ui-file-input")!.dispatchEvent(new CustomEvent("valuechange", { detail: { value: [png("cat.png")] }, bubbles: true }));
    await settle();
    await settle();
    expect(assets.upload).toHaveBeenCalledTimes(1);
    expect(assets.upload.mock.calls[0]![1]).toEqual({ documentId: "doc-7", name: "cat.png" });
    expect(editor.doc.blocks.find((block) => block.type === "image")?.attrs).toMatchObject({ src: "https://cdn.example.com/cat.png", width: 640, height: 480 });
  });

  test("a pasted image is uploaded to the editor's store", async () => {
    decodesAs(32, 16);
    const assets = store("https://cdn.example.com/p.png");
    const { editor, surface } = await mountPair((element) => {
      element.assets = assets;
      element.documentId = "doc-7";
    });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files: [png("p.png")], items: [], getData: () => "", types: ["Files"] } });
    surface.dispatchEvent(event);
    await settle();
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(assets.upload).toHaveBeenCalledTimes(1);
    expect(assets.upload.mock.calls[0]![1].documentId).toBe("doc-7");
    expect(editor.doc.blocks.some((block) => block.type === "image")).toBe(true);
  });

  test("a store set on the menu itself wins over the editor's", async () => {
    decodesAs(10, 10);
    const ofEditor = store();
    const ofMenu: ImageUploader & ReturnType<typeof store> = store("https://cdn.example.com/menu.png");
    const { menu, chooseImage, fileSection } = await mountPair((element, slash) => {
      element.assets = ofEditor;
      element.documentId = "editor-doc";
      slash.assets = ofMenu;
      slash.documentId = "menu-doc";
    });
    expect(menu.assets).toBe(ofMenu);
    expect(menu.documentId).toBe("menu-doc");
    await chooseImage();
    fileSection()!.querySelector("ui-file-input")!.dispatchEvent(new CustomEvent("valuechange", { detail: { value: [png()] }, bubbles: true }));
    await settle();
    await settle();
    expect(ofMenu.upload).toHaveBeenCalledTimes(1);
    expect(ofEditor.upload).not.toHaveBeenCalled();
  });

  test("the menu reports the editor's store and document id when it has none of its own", async () => {
    const assets = store();
    const { menu } = await mountPair((element) => {
      element.assets = assets;
      element.documentId = "doc-7";
    });
    expect(menu.assets).toBe(assets);
    expect(menu.documentId).toBe("doc-7");
  });

  test("properties set before the element was defined reach the setters", () => {
    const assets = store();
    const tag = "early-assets-editor";
    const element = document.createElement(tag);
    Object.assign(element, { assets, documentId: "doc-9" });
    document.body.append(element);
    customElements.define(tag, class extends (MolatEditor as unknown as typeof HTMLElement) {});
    const upgraded = element as MolatEditor;
    expect(upgraded.assets).toBe(assets);
    expect(upgraded.documentId).toBe("doc-9");
    expect(Object.hasOwn(upgraded, "assets")).toBe(false);
  });
});
