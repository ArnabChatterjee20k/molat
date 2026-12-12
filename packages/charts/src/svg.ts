// Writing SVG and HTML text safely. Every string that came from a table or a spec goes through
// escapeText before it is written, in text and in attribute values alike.

const XML_SPECIAL = /[&<>"']/g;
const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
// Characters XML 1.0 cannot carry (controls other than tab and line breaks, lone surrogates, FFFE/FFFF).
const NOT_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * User text set apart from the sentence around it (FIRST STRONG ISOLATE ... POP DIRECTIONAL
 * ISOLATE), so right-to-left text or bidi controls in a name can't reorder the words after it.
 */
export function isolate(text: string): string {
  return `\u2068${text}\u2069`;
}

/** Text safe inside an element or a quoted attribute value, in SVG and HTML. */
export function escapeText(text: string): string {
  return text.replace(NOT_XML, "\ufffd").replace(XML_SPECIAL, (char) => ENTITIES[char]!);
}

/** A coordinate with at most two decimals, never "-0", "NaN" or an exponent. */
export function num(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(Math.max(-1e9, Math.min(1e9, value)) * 100) / 100;
  return rounded === 0 ? "0" : String(rounded);
}

type AttributeValue = string | number | undefined;

/**
 * An element. Attribute names are fixed by this package, never taken from input; values are
 * escaped. Children are already-written markup.
 */
export function el(name: string, attributes: Record<string, AttributeValue>, ...children: string[]): string {
  let markup = `<${name}`;
  for (const key in attributes) {
    const value = attributes[key];
    if (value === undefined) continue;
    markup += ` ${key}="${typeof value === "number" ? num(value) : escapeText(value)}"`;
  }
  return children.length === 0 ? `${markup}/>` : `${markup}>${children.join("")}</${name}>`;
}

/** A text element with escaped content. */
export function textEl(content: string, attributes: Record<string, AttributeValue>): string {
  return el("text", attributes, escapeText(content));
}

/** A native tooltip for the mark it sits in. */
export function tooltip(content: string): string {
  return `<title>${escapeText(content)}</title>`;
}

/**
 * About how wide a line of text renders in the system sans, in px. Deterministic, so layout does
 * not depend on fonts installed where the chart is drawn.
 */
export function textWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code >= 0x1100) width += 1;
    else if ("il.,:;'|!".includes(char) || char === " ") width += 0.3;
    else if ("MW@%m".includes(char)) width += 0.85;
    else if (char >= "A" && char <= "Z") width += 0.66;
    else if (char >= "0" && char <= "9") width += 0.56;
    else width += 0.52;
  }
  return width * fontSize;
}

/** The text cut with an ellipsis so it fits in `maxWidth`. */
export function fitText(text: string, maxWidth: number, fontSize: number): string {
  if (textWidth(text, fontSize) <= maxWidth) return text;
  const chars = Array.from(text.length > 400 ? text.slice(0, 400) : text);
  let width = textWidth("\u2026", fontSize);
  let kept = "";
  for (const char of chars) {
    const next = textWidth(char, fontSize);
    if (width + next > maxWidth) break;
    width += next;
    kept += char;
  }
  return kept.length === 0 ? "" : `${kept.trimEnd()}\u2026`;
}
