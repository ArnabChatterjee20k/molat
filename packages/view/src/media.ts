// Videos, sounds and files to download, each with its caption under it. Nothing here plays on its own.
import { isMediaType, mediaName, mediaSize, mediaSrc, mediaTypes, type Block } from "@molat/engine";
import { showCaption } from "./image.ts";
import { ATTRS_ATTR, type BlockRenderer } from "./render.ts";

/** Set on the figure of a video or a sound the browser can't play: the stylesheet says so in words. */
export const UNPLAYABLE_ATTR = "data-unplayable";
const DOWNLOAD_CLASS = "molat-file-download";

const svgNamespace = "http://www.w3.org/2000/svg";
const filePath = "M6 3h8l4 4v14H6zM14 3v4h4";
const downloadPath = "M12 4v11M7.5 11 12 15.5 16.5 11M5 20h14";

function figureOf(block: Block, document: Document): HTMLElement {
  const dom = document.createElement("figure");
  dom.contentEditable = "false";
  // The type is how a copy of it is read back.
  dom.dataset.type = block.type;
  return dom;
}

export const renderPlayer: BlockRenderer = (block, document) => {
  const dom = figureOf(block, document);
  const player = document.createElement(block.type === "audio_player" ? "audio" : "video");
  player.controls = true;
  // Enough to show how long it is and its first picture.
  player.preload = "metadata";
  player.setAttribute("playsinline", "");
  player.addEventListener("error", () => dom.setAttribute(UNPLAYABLE_ATTR, ""));
  player.addEventListener("loadedmetadata", () => dom.removeAttribute(UNPLAYABLE_ATTR));
  dom.append(player);

  const update = ({ type, attrs }: Block): boolean => {
    const src = mediaSrc(attrs);
    // Setting the same address again would stop what is playing.
    if (src === null) {
      dom.setAttribute(UNPLAYABLE_ATTR, "");
      player.removeAttribute("src");
    } else if (player.getAttribute("src") !== src) {
      dom.removeAttribute(UNPLAYABLE_ATTR);
      player.setAttribute("src", src);
    }
    const name = mediaName(attrs);
    player.setAttribute("aria-label", name || (isMediaType(type) ? mediaTypes[type] : type));
    // Only a name it was given: a copy is read back from it.
    if (typeof attrs?.name === "string" && name) player.title = name;
    else player.removeAttribute("title");
    showCaption(dom, attrs);
    return true;
  };
  update(block);
  return { dom, update };
};

export const renderFile: BlockRenderer = (block, document) => {
  const dom = figureOf(block, document);
  const link = document.createElement("a");
  link.className = "molat-file";
  link.rel = "noopener";
  // Another site's file opens beside this page, not in its place: browsers ignore `download` there.
  link.target = "_blank";
  const name = document.createElement("span");
  name.className = "molat-file-name";
  const size = document.createElement("span");
  size.className = "molat-file-size";
  const download = document.createElement("span");
  download.className = DOWNLOAD_CLASS;
  download.append(iconOf(downloadPath, document));
  link.append(iconOf(filePath, document), name, " ", size, download);
  dom.append(link);

  const update = ({ attrs }: Block): boolean => {
    const src = mediaSrc(attrs);
    const shownName = mediaName(attrs) || mediaTypes.file_download;
    if (src === null) link.removeAttribute("href");
    else link.setAttribute("href", src);
    link.download = shownName;
    name.textContent = shownName;
    size.textContent = mediaSize(attrs);
    if (typeof attrs?.size === "number") link.setAttribute(ATTRS_ATTR, JSON.stringify({ size: attrs.size }));
    else link.removeAttribute(ATTRS_ATTR);
    showCaption(dom, attrs);
    return true;
  };
  update(block);
  return { dom, update };
};

function iconOf(d: string, document: Document): SVGElement {
  const svg = document.createElementNS(svgNamespace, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svgNamespace, "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}

/** Whether a click on a file only selects it: while the text can be edited, just the arrow at its end downloads it. */
export function isSelectingFile(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".molat-file") !== null && target.closest(`.${DOWNLOAD_CLASS}`) === null;
}

export function isPlayer(target: EventTarget | null): boolean {
  return target instanceof Element && target.matches("video, audio");
}
