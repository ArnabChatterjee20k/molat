import { imageAlign, imageAligns, imageCaption } from "@molat/engine";
import "@ui-sdk/web/popover";
import type { BlockOptions } from "./block-menu.ts";
import { setMarkup } from "./editor-element.ts";
import { icons } from "./icons.ts";
import { markInstant } from "./input-modality.ts";
import { closeForReading, runEdit } from "./read-only.ts";
import { focusText } from "./shown-views.ts";
import type { MolatSlashMenu } from "./slash-menu.ts";

/** The slash menu of a controller on `element`'s page, whose Image field also asks for another picture. */
export function slashMenuFor(element: HTMLElement, controller: unknown): MolatSlashMenu | undefined {
  const menus = (element.getRootNode() as ParentNode).querySelectorAll<MolatSlashMenu>("molat-slash-menu");
  return [...menus].find((menu) => menu.controller === controller && "replaceImage" in menu);
}

/** What the tools use from modules the page has loaded already. */
export const imageToolParts = { closeForReading, focusText, icons, imageAlign, imageCaption, markInstant, runEdit, setMarkup, slashMenuFor };

export const imageOptions: BlockOptions = {
  label: "Image options",
  choices: { label: "Align", values: Object.entries(imageAligns).map(([value, label]) => ({ value, label })) },
  chosen: (block) => imageAlign(block.attrs) ?? "left",
  choose: (block, align) => ({ command: "setBlockAttrs", args: { blockId: block.id, attrs: { align } } }),
  edits: [
    { value: "caption", label: (block) => (imageCaption(block.attrs) ? "Edit caption" : "Add caption") },
    { value: "alt", label: () => "Alt text" },
    { value: "size", label: () => "Resize" },
    { value: "replace", label: () => "Replace", isOffered: (menu) => slashMenuFor(menu, menu.controller) !== undefined },
  ],
  drawnIn: "img",
  editAt: (target) => (target.closest("figure > figcaption") ? "caption" : null),
  loadTools: async () => {
    const { imageTools } = await import("./image-tools.ts");
    return (menu) => imageTools(menu, imageToolParts);
  },
  // The menu shows only while the image is the one block selected.
  remove: { label: "Remove image", action: () => ({ command: "deleteSelection", args: {} }) },
};
