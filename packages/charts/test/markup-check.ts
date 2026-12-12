// A strict reader for the SVG and HTML this package writes. It accepts only well-formed markup made
// of known elements and attributes, so a test fails if any input text escapes its context.

export interface MarkupElement {
  name: string;
  attributes: Map<string, string>;
  /** Text directly inside, with entities decoded. */
  text: string;
  children: MarkupElement[];
}

const SVG_ELEMENTS = new Set(["svg", "title", "desc", "g", "rect", "path", "line", "circle", "text"]);
const HTML_ELEMENTS = new Set(["table", "caption", "thead", "tbody", "tr", "th", "td", "a", "bdi"]);
const ATTRIBUTES = new Set([
  "xmlns", "viewBox", "role", "aria-labelledby", "aria-hidden", "font-family", "id", "x", "y", "x1", "x2", "y1", "y2", "cx", "cy", "r", "rx",
  "width", "height", "d", "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-linejoin", "stroke-linecap", "shape-rendering",
  "text-anchor", "font-size", "font-weight", "transform", "style", "scope", "class", "colspan", "href", "rel", "dir",
]);
const ENTITY = /^&(?:amp|lt|gt|quot|#39);/;
const DECODE: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

function decode(text: string, where: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === "<" || char === ">" || char === '"') throw new Error(`raw ${char} in ${where}`);
    if (char === "&") {
      const match = ENTITY.exec(text.slice(i, i + 6));
      if (!match) throw new Error(`bare & in ${where}`);
      out += DECODE[match[0]]!;
      i += match[0].length - 1;
    } else out += char;
  }
  return out;
}

/** The markup as a tree. Throws on anything malformed, unknown or unsafe. */
export function readMarkup(markup: string, kind: "svg" | "html"): MarkupElement {
  const allowed = kind === "svg" ? SVG_ELEMENTS : HTML_ELEMENTS;
  const root: MarkupElement = { name: "#root", attributes: new Map(), text: "", children: [] };
  const stack = [root];
  const tag = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w:-]+="[^"]*")*)\s*(\/?)>/y;
  let i = 0;
  while (i < markup.length) {
    const next = markup.indexOf("<", i);
    const end = next === -1 ? markup.length : next;
    if (end > i) stack.at(-1)!.text += decode(markup.slice(i, end), `text in <${stack.at(-1)!.name}>`);
    if (next === -1) break;
    tag.lastIndex = next;
    const match = tag.exec(markup);
    if (!match) throw new Error(`malformed tag at ${next}: ${markup.slice(next, next + 60)}`);
    const [whole, closing, name, attributeText, selfClosing] = match;
    i = next + whole.length;
    if (!allowed.has(name!)) throw new Error(`element <${name}> is not allowed`);
    if (closing) {
      const open = stack.pop()!;
      if (open.name !== name) throw new Error(`</${name}> closes <${open.name}>`);
      continue;
    }
    const attributes = new Map<string, string>();
    for (const [, key, value] of attributeText!.matchAll(/([\w:-]+)="([^"]*)"/g)) {
      if (!ATTRIBUTES.has(key!) || /^on/i.test(key!)) throw new Error(`attribute ${key} is not allowed`);
      if (attributes.has(key!)) throw new Error(`attribute ${key} repeated`);
      attributes.set(key!, decode(value!, `attribute ${key}`));
    }
    const element: MarkupElement = { name: name!, attributes, text: "", children: [] };
    stack.at(-1)!.children.push(element);
    if (!selfClosing) stack.push(element);
  }
  if (stack.length !== 1) throw new Error(`<${stack.at(-1)!.name}> is never closed`);
  if (root.children.length !== 1 || root.text.trim() !== "") throw new Error("expected one root element");
  return root.children[0]!;
}

export function* walk(element: MarkupElement): Generator<MarkupElement> {
  yield element;
  for (const child of element.children) yield* walk(child);
}

/** All text in the tree, as a reader would hear it. */
export function allText(element: MarkupElement): string {
  return element.text + element.children.map(allText).join("");
}
