import { imageAlign, imageAligns, imageCaption, mediaName } from "@molat/engine";
import "@ui-sdk/web/popover";
import type { BlockOptions, MolatBlockMenu } from "./block-menu.ts";
import { setMarkup } from "./editor-element.ts";
import { icons } from "./icons.ts";
import { markInstant } from "./input-modality.ts";
import { closeForReading, runEdit } from "./read-only.ts";
import { focusText } from "./shown-views.ts";
import type { MolatSlashMenu } from "./slash-menu.ts";

/** The slash menu of a controller on `element`'s page, whose field for an image or another file also asks for one to replace it. */
export function slashMenuFor(element: HTMLElement, controller: unknown): MolatSlashMenu | undefined {
  const menus = (element.getRootNode() as ParentNode).querySelectorAll<MolatSlashMenu>("molat-slash-menu");
  return [...menus].find((menu) => menu.controller === controller && "replaceSource" in menu);
}

/** What the tools use from modules the page has loaded already. */
export const imageToolParts = { closeForReading, focusText, icons, imageAlign, imageCaption, markInstant, mediaName, runEdit, setMarkup };

type BlockEdit = NonNullable<BlockOptions["edits"]>[number];

export const captionEdit: BlockEdit = { value: "caption", label: (block) => (imageCaption(block.attrs) ? "Edit caption" : "Add caption"), field: { label: "Caption", text: imageCaption, savesWhenLeft: true } };
export const replaceEdit: BlockEdit = { value: "replace", label: () => "Replace", isOffered: (menu) => slashMenuFor(menu, menu.controller) !== undefined, start: (menu, block) => slashMenuFor(menu, menu.controller)?.replaceSource(block) };
export const editCaptionAt = (target: Element): string | null => (target.closest("figure > figcaption") ? "caption" : null);
export const loadImageTools = async () => {
  const { imageTools } = await import("./image-tools.ts");
  return (menu: MolatBlockMenu) => imageTools(menu, imageToolParts);
};

export const imageOptions: BlockOptions = {
  label: "Image options",
  choices: {
    label: "Align",
    values: Object.entries(imageAligns).map(([value, label]) => ({ value, label })),
    chosen: (block) => imageAlign(block.attrs) ?? "left",
    choose: (block, align) => ({ command: "setBlockAttrs", args: { blockId: block.id, attrs: { align } } }),
  },
  edits: [
    captionEdit,
    { value: "alt", label: () => "Alt text", field: { label: "Alt text", text: (attrs) => (typeof attrs?.alt === "string" ? attrs.alt : "") } },
    { value: "size", label: () => "Resize", field: { label: "Image width" } },
    replaceEdit,
  ],
  drawnIn: "img",
  editAt: editCaptionAt,
  loadTools: loadImageTools,
  // The menu shows only while the image is the one block selected.
  remove: { label: "Remove image", action: () => ({ command: "deleteSelection", args: {} }) },
};
