// @vitest-environment happy-dom
import type { Attrs, Doc } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";
import { createTestEditor } from "./editor.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

function show(type: string, attrs: Attrs, canEdit = true) {
  const el = document.createElement("div");
  document.body.append(el);
  const doc: Doc = { blocks: [{ id: "m", type, attrs }, { id: "p", type: "paragraph", content: [{ text: "under" }] }] };
  const editor = createTestEditor(doc);
  view = mountView(el, editor, { input: "contenteditable", ...(canEdit ? {} : { readOnly: true }) });
  const set = (changed: Attrs) => expect(editor.run("setBlockAttrs", { blockId: "m", attrs: changed }).ok).toBe(true);
  return { figure: el.querySelector("figure")!, editor, set };
}

describe.each(["video_player", "audio_player"])("a %s", (type) => {
  it("has the browser's controls, never plays on its own, and says its name", () => {
    const { figure, set } = show(type, { src: "https://a.b/clip.mp4", caption: "<i>Take</i> two" });
    const player = figure.querySelector<HTMLMediaElement>(type.replace("_player", ""))!;
    expect([player.controls, player.autoplay, player.hasAttribute("autoplay"), player.getAttribute("preload")]).toEqual([true, false, false, "metadata"]);
    expect(player.getAttribute("aria-label")).toBe("clip.mp4");
    expect(figure.querySelector("figcaption")!.textContent).toBe("<i>Take</i> two");
    set({ name: "Demo", caption: null });
    expect(figure.querySelector(type.replace("_player", ""))).toBe(player);
    expect(player.getAttribute("aria-label")).toBe("Demo");
    expect(figure.querySelector("figcaption")).toBeNull();
  });

  it("keeps playing when something else about it changes", () => {
    const { figure, set } = show(type, { src: "https://a.b/clip.mp4" });
    const player = figure.querySelector(type.replace("_player", ""))!;
    let addressesSet = 0;
    const setAttribute = player.setAttribute.bind(player);
    player.setAttribute = (name, value) => {
      if (name === "src") addressesSet += 1;
      setAttribute(name, value);
    };
    set({ caption: "New" });
    expect(addressesSet).toBe(0);
    set({ src: "https://a.b/other.mp4" });
    expect(addressesSet).toBe(1);
  });

  it("opens only a safe address, and says when it can't be played", () => {
    for (const src of ["javascript:x", "&#100;ata:text/html,x", "data:video/mp4;base64,AAAA", ""]) {
      const { figure } = show(type, { src });
      expect(figure.querySelector(type.replace("_player", ""))!.hasAttribute("src"), src).toBe(false);
      expect(figure.hasAttribute("data-unplayable")).toBe(true);
      view!.destroy();
    }
    const { figure, set } = show(type, { src: "gone.mp4" });
    expect(figure.hasAttribute("data-unplayable")).toBe(false);
    figure.querySelector(type.replace("_player", ""))!.dispatchEvent(new Event("error"));
    expect(figure.hasAttribute("data-unplayable")).toBe(true);
    set({ src: "there.mp4" });
    expect(figure.hasAttribute("data-unplayable")).toBe(false);
  });
});

describe("a file", () => {
  const click = (target: Element) => {
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    // Nothing is loaded here: only whether a click would be let through.
    document.addEventListener("click", (last) => (Object.assign(event, { wasFollowed: !last.defaultPrevented }), last.preventDefault()), { once: true });
    target.closest("a")!.removeAttribute("href");
    target.dispatchEvent(event);
    return (event as MouseEvent & { wasFollowed?: boolean }).wasFollowed;
  };

  it("shows its name and size, and is saved under a name that says what it is", () => {
    const { figure, set } = show("file_download", { src: "https://a.b/r?id=1", name: "inv\u202efdp.exe\n", size: 1_200_000 });
    const link = figure.querySelector("a")!;
    expect(link.textContent).toBe("invfdp.exe 1.2 MB");
    expect([link.getAttribute("href"), link.download, link.rel, link.target]).toEqual(["https://a.b/r?id=1", "invfdp.exe", "noopener", "_blank"]);
    set({ name: null, size: null });
    expect(link.textContent!.trim()).toBe("r");
    set({ src: "https://a.b/" });
    expect(link.textContent!.trim()).toBe("File");
  });

  it("has no link for an address that may not be opened", () => {
    const { figure } = show("file_download", { src: "java&#115;cript:x", name: "a.pdf" });
    expect(figure.querySelector("a")!.hasAttribute("href")).toBe(false);
  });

  it("is only selected by a click while editing, except on its arrow, and downloads when reading", () => {
    const { figure } = show("file_download", { src: "#r.pdf" });
    expect(click(figure.querySelector(".molat-file-name")!)).toBe(false);
    expect(click(figure.querySelector(".molat-file-download path")!)).toBe(true);
    view!.destroy();
    expect(click(show("file_download", { src: "#r.pdf" }, false).figure.querySelector(".molat-file-name")!)).toBe(true);
  });
});
