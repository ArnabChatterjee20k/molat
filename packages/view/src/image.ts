// An image: the picture at its size and place in the column, and its caption under it.
import { imageAlign, imageCaption, isSafeImageUrl, type Attrs, type Block } from "@molat/engine";
import type { BlockRenderer } from "./render.ts";

/** The margins that put a picture at the end or in the middle of the column. */
const margins = { left: "", center: "auto", right: "auto 0" };

export const renderImage: BlockRenderer = (block, document) => {
  const dom = document.createElement("figure");
  dom.contentEditable = "false";
  const img = document.createElement("img");
  dom.append(img);

  const update = ({ attrs }: Block): boolean => {
    const { src, alt, width, height } = attrs ?? {};
    // Same rule as every other reader and renderer: no script or SVG data URLs.
    const address = typeof src === "string" && isSafeImageUrl(src) ? src : null;
    // Setting the same address again would load it again.
    if (address === null) img.removeAttribute("src");
    else if (img.getAttribute("src") !== address) img.setAttribute("src", address);
    img.alt = typeof alt === "string" ? alt : "";
    for (const [name, size] of [["width", width], ["height", height]] as const) {
      if (typeof size === "number") img[name] = size;
      else img.removeAttribute(name);
    }
    // With its size known, the image's space is held before it loads, so nothing below it moves.
    const isSized = typeof width === "number" && typeof height === "number" && width > 0 && height > 0;
    img.style.setProperty("aspect-ratio", isSized ? `auto ${width} / ${height}` : "");
    // Inline, so that a copy pasted elsewhere sits in the same place.
    const align = imageAlign(attrs) ?? "left";
    dom.style.textAlign = align === "left" ? "" : align;
    img.style.display = align === "left" ? "" : "block";
    img.style.setProperty("margin-inline", margins[align]);
    showCaption(dom, attrs);
    return true;
  };
  update(block);
  return { dom, update };
};

/** Puts a block's caption under what its `<figure>` shows, or takes it away. */
export function showCaption(figure: HTMLElement, attrs: Attrs | undefined): void {
  const text = imageCaption(attrs);
  let caption = figure.querySelector("figcaption");
  if (!text) {
    caption?.remove();
    return;
  }
  if (!caption) figure.append((caption = figure.ownerDocument.createElement("figcaption")));
  caption.textContent = text;
}
