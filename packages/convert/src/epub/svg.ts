// SVG pictures for a book. They are written out again from what was read, so the file in the book is always well formed.
import { el, escapeText, parseXml, textOf, writableText, XmlSyntaxError, type XmlElement } from "../xml.ts";

/** Longest SVG kept, in bytes: all of it is read. */
const maxSvgBytes = 2 * 1024 * 1024;

/** Elements that draw, or describe what is drawn. Others are left out: programs that show SVG draw nothing for them. */
const drawingElements = new Set(
  ("a animate animateColor animateMotion animateTransform circle clipPath defs desc ellipse feBlend feColorMatrix feComponentTransfer feComposite " +
    "feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feImage " +
    "feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence filter g image line linearGradient " +
    "marker mask mpath path pattern polygon polyline radialGradient rect set stop style svg switch symbol text textPath title tref tspan use view").split(" "),
);

/** Elements a picture may not look right without, and that a book can't hold: with one of them it is not kept. */
const refusedElements = new Set(["script", "foreignObject"]);

/** Attributes whose value is CSS that may name a file. The last four are what an animation sets another attribute to. */
const cssAttributes = new Set("style fill stroke filter mask clip-path marker marker-start marker-mid marker-end cursor color-profile from to by values".split(" "));

/**
 * The picture as a book can hold it, or null when it can't: it isn't SVG in UTF-8, or it runs code, holds HTML or loads
 * something from outside the file. Left out: links, metadata, what drawing programs add for themselves, and unknown elements.
 */
export function bookSvg(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length > maxSvgBytes) return null;
  try {
    // Web pages may write &nbsp;, which XML doesn't know. Any other name stands for text only its author's file defines.
    const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replaceAll("&nbsp;", "\u00a0");
    const markup = without(without(source, "<!--", "-->"), "<![CDATA[", "]]>");
    if (/<\?xml-stylesheet/i.test(markup) || /&(?!(?:lt|gt|amp|quot|apos);)[a-z_][\w.-]{0,100};/i.test(markup)) return null;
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
  if (refusedElements.has(name)) throw new NotStill();
  if (!drawingElements.has(name)) return "";
  const attrs: Record<string, string> = Object.create(null);
  Object.assign(attrs, namespaces);
  for (const [attribute, read] of Object.entries(element.attrs)) {
    // Checked as it will be written: a character that is dropped can't hide a word.
    const value = writableText(read);
    const isHref = attribute === "href" || attribute === "xlink:href";
    // Nobody can follow a link inside a picture.
    if (isHref && name === "a") continue;
    if (/^on/i.test(attribute) || attribute === "xml:base" || (attribute === "attributeName" && /href/i.test(value))) throw new NotStill();
    if ((isHref || attribute === "src") && !/^\s*(#|data:image\/(png|jpeg|gif|webp)[;,])/i.test(value)) throw new NotStill();
    if (cssAttributes.has(attribute) && loadsFiles(value)) throw new NotStill();
    if (isHref || attribute === "xml:space" || attribute === "xml:lang" || /^[a-z_][\w.-]*$/i.test(attribute)) attrs[attribute] = value;
  }
  if (name === "style") {
    const css = writableText(textOf(element));
    if (loadsFiles(css)) throw new NotStill();
    return el(name, attrs, escapeText(css));
  }
  return el(name, attrs, element.children.map((child) => (typeof child === "string" ? escapeText(child) : drawingXml(child))).join(""));
}

/** Whether CSS may load a file. An escape can spell any of the names that do, and a comment can stand inside them. */
function loadsFiles(css: string): boolean {
  const names = /@import|image-set\(|image\(|src\(|url\((?!\s*["']?#)/i;
  return css.includes("\\") || names.test(css) || names.test(without(css, "/*", "*/"));
}

/** The text without the parts between two marks. A part left open stays. */
function without(text: string, opening: string, closing: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const start = text.indexOf(opening, at);
    const end = start === -1 ? -1 : text.indexOf(closing, start + opening.length);
    if (end === -1) return out + text.slice(at);
    out += text.slice(at, start);
    at = end + closing.length;
  }
}
