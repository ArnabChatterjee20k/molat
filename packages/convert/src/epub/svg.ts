// SVG pictures for a book. They are written out again from what was read, so the file in the book is always well formed.
import { el, escapeText, parseXml, textOf, XmlSyntaxError, type XmlElement } from "../xml.ts";

/** Longest SVG kept, in bytes: all of it is read. */
const maxSvgBytes = 2 * 1024 * 1024;

/** Elements that draw, or describe what is drawn. A picture with any other is not kept, except those from another namespace. */
const drawingElements = new Set(
  ("a animate animateColor animateMotion animateTransform circle clipPath defs desc ellipse feBlend feColorMatrix feComponentTransfer feComposite " +
    "feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feImage " +
    "feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence filter g image line linearGradient " +
    "marker mask mpath path pattern polygon polyline radialGradient rect set stop style svg switch symbol text textPath title tref tspan use view").split(" "),
);

/**
 * The picture as a book can hold it, or null when it can't: it isn't SVG in UTF-8, or it runs code, holds HTML or loads
 * something from outside the file. Left out: links, metadata, and what drawing programs add for themselves.
 */
export function bookSvg(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length > maxSvgBytes) return null;
  try {
    // Web pages may write &nbsp;, which XML doesn't know. Any other name stands for text only its author's file defines.
    const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replaceAll("&nbsp;", "\u00a0");
    if (/<\?xml-stylesheet/i.test(source) || /&(?!(?:lt|gt|amp|quot|apos);)[a-z_][\w.-]{0,100};/i.test(source)) return null;
    const root = parseXml(source);
    if (drawingName(root) !== "svg") return null;
    return new TextEncoder().encode(drawingXml(root, { xmlns: "http://www.w3.org/2000/svg", "xmlns:xlink": "http://www.w3.org/1999/xlink" }));
  } catch (error) {
    // TextDecoder throws a TypeError for bytes that are not UTF-8.
    if (error instanceof NotStill || error instanceof XmlSyntaxError || error instanceof TypeError) return null;
    throw error;
  }
}

/** The picture runs code or loads something. */
class NotStill extends Error {}

const drawingName = (element: XmlElement): string => element.name.replace(/^svg:/, "");

/** Recurses once per level; the XML reader refuses more than 256. */
function drawingXml(element: XmlElement, namespaces: Readonly<Record<string, string>> = {}): string {
  const name = drawingName(element);
  if (name.includes(":") || name === "metadata") return "";
  if (!drawingElements.has(name)) throw new NotStill();
  const attrs: Record<string, string> = Object.create(null);
  Object.assign(attrs, namespaces);
  for (const [attribute, value] of Object.entries(element.attrs)) {
    const isHref = attribute === "href" || attribute === "xlink:href";
    // Nobody can follow a link inside a picture.
    if (isHref && name === "a") continue;
    if (/^on/i.test(attribute) || attribute === "xml:base" || (attribute === "attributeName" && /href/i.test(value))) throw new NotStill();
    if ((isHref || attribute === "src") && !/^\s*(#|data:image\/(png|jpeg|gif|webp)[;,])/i.test(value)) throw new NotStill();
    if (loadsFiles(value)) throw new NotStill();
    if (isHref || attribute === "xml:space" || attribute === "xml:lang" || /^[a-z_][\w.-]*$/i.test(attribute)) attrs[attribute] = value;
  }
  if (name === "style") {
    const css = textOf(element);
    if (loadsFiles(css)) throw new NotStill();
    return el(name, attrs, escapeText(css));
  }
  return el(name, attrs, element.children.map((child) => (typeof child === "string" ? escapeText(child) : drawingXml(child))).join(""));
}

/** Whether CSS may load a file. Asked of every attribute, since many hold CSS values. */
function loadsFiles(css: string): boolean {
  const names = /@import|image-set\(|image\(|src\(|url\((?!\s*["']?#)/i;
  if (names.test(css)) return true;
  const isCss = /[{:(@]/.test(css);
  // An escape can spell any of those names, and a comment can stand inside them.
  return isCss && (css.includes("\\") || names.test(withoutComments(css)));
}

function withoutComments(css: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const start = css.indexOf("/*", at);
    const end = start === -1 ? -1 : css.indexOf("*/", start + 2);
    if (end === -1) return out + css.slice(at);
    out += css.slice(at, start);
    at = end + 2;
  }
}
