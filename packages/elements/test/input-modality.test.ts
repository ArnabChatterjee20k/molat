// @vitest-environment happy-dom
// Its own file: input tracking is page-wide state, so it starts here from a fresh page.
import { createEditor } from "@molat/engine";
import { describe, expect, test } from "vitest";
import "../src/index.ts";
import type { MolatEditor, MolatLinkPopover } from "../src/index.ts";
import { settle } from "./dom.ts";

describe("keyboard-opened popups", () => {
  test("the very first Mod+K on a page, with only an editor and a link popover, opens it without animation", async () => {
    const root = document.createElement("div");
    root.innerHTML = `<molat-editor aria-label="Notes"></molat-editor><molat-link-popover></molat-link-popover>`;
    document.body.append(root);
    const editor = Object.assign(
      createEditor({
        doc: { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "text" }] }] },
        selection: { kind: "text", anchor: { blockId: "p1", offset: 0 }, head: { blockId: "p1", offset: 4 } },
      }),
      { rectOf: () => ({ x: 10, y: 10, width: 40, height: 16 }) },
    );
    const element = root.querySelector<MolatEditor>("molat-editor")!;
    const links = root.querySelector<MolatLinkPopover>("molat-link-popover")!;
    element.controller = links.controller = editor;
    await settle();
    const surface = element.view!.dom;
    surface.focus();
    surface.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(links.isEditing).toBe(true);
    expect(document.querySelector(".molat-link-popover-content")!.hasAttribute("data-molat-instant")).toBe(true);
  });
});
