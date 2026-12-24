// A small XML reader and writer for OOXML and ODF parts. No DOM, so it runs in Node and in workers.
// Element names are rewritten to a canonical prefix per namespace ("w:p" whatever prefix the file used).
// DOCTYPE declarations are skipped and custom entities are never expanded.

export interface XmlElement {
  readonly name: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly XmlNode[];
}
export type XmlNode = XmlElement | string;

/** Canonical prefix for each namespace we read. Strict OOXML namespaces map to the same prefix as transitional. */
const canonicalPrefixes: Readonly<Record<string, string>> = {
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main": "w",
  "http://purl.oclc.org/ooxml/wordprocessingml/main": "w",
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships": "r",
  "http://purl.oclc.org/ooxml/officeDocument/relationships": "r",
  "http://schemas.openxmlformats.org/package/2006/relationships": "rel",
  "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing": "wp",
  "http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing": "wp",
  "http://schemas.openxmlformats.org/drawingml/2006/main": "a",
  "http://purl.oclc.org/ooxml/drawingml/main": "a",
  "http://schemas.openxmlformats.org/drawingml/2006/picture": "pic",
  "http://purl.oclc.org/ooxml/drawingml/picture": "pic",
  "http://schemas.openxmlformats.org/drawingml/2006/chart": "c",
  "http://purl.oclc.org/ooxml/drawingml/chart": "c",
  "http://schemas.openxmlformats.org/drawingml/2006/diagram": "dgm",
  "http://purl.oclc.org/ooxml/drawingml/diagram": "dgm",
  "http://schemas.openxmlformats.org/officeDocument/2006/math": "m",
  "http://purl.oclc.org/ooxml/officeDocument/math": "m",
  "http://schemas.microsoft.com/office/word/2010/wordml": "w14",
  "http://schemas.microsoft.com/office/word/2012/wordml": "w15",
  "http://schemas.openxmlformats.org/markup-compatibility/2006": "mc",
  "urn:schemas-microsoft-com:vml": "v",
  "urn:schemas-microsoft-com:office:office": "o",
  "http://www.w3.org/XML/1998/namespace": "xml",
  "http://www.w3.org/2000/svg": "svg",
  "http://www.w3.org/1999/xlink": "xlink",
  "http://www.w3.org/1998/Math/MathML": "math",
  "http://schemas.openxmlformats.org/package/2006/content-types": "ct",
  "urn:oasis:names:tc:opendocument:xmlns:office:1.0": "office",
  "urn:oasis:names:tc:opendocument:xmlns:text:1.0": "text",
  "urn:oasis:names:tc:opendocument:xmlns:table:1.0": "table",
  "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0": "draw",
  "urn:oasis:names:tc:opendocument:xmlns:style:1.0": "style",
  "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0": "fo",
  "urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0": "svg",
  "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0": "manifest",
};

/** Deeper nesting than any real document part; the walkers that read the tree recurse once per level. */
export const maxDepth = 256;

export class XmlSyntaxError extends Error {
  readonly position: number;

  constructor(message: string, position: number) {
    super(`${message} at ${position}`);
    this.position = position;
    this.name = "XmlSyntaxError";
  }
}

/** The namespace each prefix stands for at this place in the file; undefined for one that was only declared elsewhere. */
type Scope = Map<string, string | undefined>;

interface OpenElement {
  rawName: string;
  rawAttrs: [string, string][];
  /** What the prefixes it declares stood for around it, in the order it declares them. */
  outer: [prefix: string, namespace: string | undefined][];
  children: XmlNode[];
}

/** The text of an XML file: UTF-8, or UTF-16 with a byte order mark. */
export function decodeXmlBytes(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  return new TextDecoder("utf-8").decode(bytes);
}

/** Parses an XML document and returns its root element. */
export function parseXml(source: string): XmlElement {
  let pos = 0;
  const length = source.length;
  const stack: OpenElement[] = [];
  let root: XmlElement | undefined;
  const scope: Scope = new Map([["xml", "http://www.w3.org/XML/1998/namespace"]]);

  const pushNode = (node: XmlNode) => {
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(node);
    else if (typeof node !== "string") root = node;
  };

  while (pos < length) {
    const lt = source.indexOf("<", pos);
    if (lt === -1) break;
    if (lt > pos && stack.length > 0) pushNode(decodeEntities(source.slice(pos, lt), pos));
    if (source.startsWith("<!--", lt)) {
      pos = findEnd(source, "-->", lt) + 3;
    } else if (source.startsWith("<![CDATA[", lt)) {
      const end = findEnd(source, "]]>", lt);
      if (stack.length > 0) pushNode(source.slice(lt + 9, end));
      pos = end + 3;
    } else if (source.startsWith("<?", lt)) {
      pos = findEnd(source, "?>", lt) + 2;
    } else if (source.startsWith("<!", lt)) {
      pos = skipDeclaration(source, lt);
    } else if (source[lt + 1] === "/") {
      const end = findEnd(source, ">", lt);
      const rawName = source.slice(lt + 2, end).trim();
      const open = stack.pop();
      if (!open || open.rawName !== rawName) throw new XmlSyntaxError(`Unexpected </${rawName}>`, lt);
      pushNode(finishElement(open, scope));
      pos = end + 1;
    } else {
      const tag = readStartTag(source, lt);
      const open: OpenElement = { rawName: tag.name, rawAttrs: tag.attrs, outer: declare(tag.attrs, scope), children: [] };
      if (tag.selfClosing) pushNode(finishElement(open, scope));
      else if (stack.length >= maxDepth) throw new XmlSyntaxError(`Elements nested deeper than ${maxDepth}`, lt);
      else stack.push(open);
      pos = tag.end;
    }
  }
  if (stack.length > 0) throw new XmlSyntaxError(`Unclosed <${stack[stack.length - 1]!.rawName}>`, length);
  if (!root) throw new XmlSyntaxError("No root element", 0);
  return root;
}

function findEnd(source: string, token: string, from: number): number {
  const end = source.indexOf(token, from);
  if (end === -1) throw new XmlSyntaxError(`Missing "${token}"`, from);
  return end;
}

/** Skips <!DOCTYPE …> including an internal subset in brackets. */
function skipDeclaration(source: string, from: number): number {
  let depth = 0;
  for (let i = from + 2; i < source.length; i++) {
    const ch = source[i];
    if (ch === "[") depth++;
    else if (ch === "]") depth--;
    else if (ch === ">" && depth <= 0) return i + 1;
  }
  throw new XmlSyntaxError("Unclosed declaration", from);
}

function readStartTag(source: string, lt: number): { name: string; attrs: [string, string][]; selfClosing: boolean; end: number } {
  let i = lt + 1;
  const nameStart = i;
  while (i < source.length && !/[\s/>]/.test(source[i]!)) i++;
  const name = source.slice(nameStart, i);
  if (!name) throw new XmlSyntaxError("Empty tag name", lt);
  const attrs: [string, string][] = [];
  for (;;) {
    while (i < source.length && /\s/.test(source[i]!)) i++;
    const ch = source[i];
    if (ch === undefined) throw new XmlSyntaxError(`Unclosed <${name}`, lt);
    if (ch === ">") return { name, attrs, selfClosing: false, end: i + 1 };
    if (ch === "/" && source[i + 1] === ">") return { name, attrs, selfClosing: true, end: i + 2 };
    const attrStart = i;
    while (i < source.length && !/[\s=/>]/.test(source[i]!)) i++;
    const attrName = source.slice(attrStart, i);
    while (/\s/.test(source[i] ?? "")) i++;
    if (source[i] !== "=") throw new XmlSyntaxError(`Attribute ${attrName} has no value`, i);
    i++;
    while (/\s/.test(source[i] ?? "")) i++;
    const quote = source[i];
    if (quote !== '"' && quote !== "'") throw new XmlSyntaxError("Unquoted attribute value", i);
    const valueEnd = findEnd(source, quote, i + 1);
    attrs.push([attrName, decodeEntities(source.slice(i + 1, valueEnd), i)]);
    i = valueEnd + 1;
  }
}

/** Puts the namespaces an element declares in `scope`, and returns what they replace. One scope for all: a copy per element would take time for every declaration around it. */
function declare(attrs: readonly [string, string][], scope: Scope): OpenElement["outer"] {
  const outer: OpenElement["outer"] = [];
  for (const [name, value] of attrs) {
    if (name !== "xmlns" && !name.startsWith("xmlns:")) continue;
    const prefix = name.slice(6);
    outer.push([prefix, scope.get(prefix)]);
    scope.set(prefix, value);
  }
  return outer;
}

function canonicalName(rawName: string, scope: Scope, isAttribute: boolean): string {
  const colon = rawName.indexOf(":");
  const prefix = colon === -1 ? "" : rawName.slice(0, colon);
  const local = colon === -1 ? rawName : rawName.slice(colon + 1);
  // Unprefixed attributes have no namespace.
  if (colon === -1 && isAttribute) return local;
  const uri = scope.get(prefix);
  if (uri === undefined) return rawName;
  const canonical = Object.hasOwn(canonicalPrefixes, uri) ? canonicalPrefixes[uri] : undefined;
  if (canonical === undefined) return rawName;
  return canonical === "" ? local : `${canonical}:${local}`;
}

/** The element once it is closed. What it declared is over with it. */
function finishElement(open: OpenElement, scope: Scope): XmlElement {
  // No prototype: attribute names come from the file.
  const attrs: Record<string, string> = Object.create(null);
  for (const [name, value] of open.rawAttrs) {
    if (name === "xmlns" || name.startsWith("xmlns:")) continue;
    attrs[canonicalName(name, scope, true)] = value;
  }
  const name = canonicalName(open.rawName, scope, false);
  // Backwards, for a prefix it declares twice.
  for (let i = open.outer.length - 1; i >= 0; i--) {
    const [prefix, namespace] = open.outer[i]!;
    // Also when it stood for nothing: a Map looks past each entry deleted for a key, so declaring one prefix over and over would take longer each time.
    scope.set(prefix, namespace);
  }
  return { name, attrs, children: open.children };
}

const namedEntities: Readonly<Record<string, string>> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function decodeEntities(text: string, position: number): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code > 0x10ffff) throw new XmlSyntaxError(`Bad character reference ${whole}`, position);
      return String.fromCodePoint(code);
    }
    const named = Object.hasOwn(namedEntities, body) ? namedEntities[body] : undefined;
    // Unknown entities are left as written: we never expand DTD-defined entities.
    return named ?? whole;
  });
}

// ---- Reading helpers ----

export function childElements(element: XmlElement, name?: string): XmlElement[] {
  const result: XmlElement[] = [];
  for (const child of element.children) {
    if (typeof child !== "string" && (name === undefined || child.name === name)) result.push(child);
  }
  return result;
}

export function firstChild(element: XmlElement | undefined, name: string): XmlElement | undefined {
  if (!element) return undefined;
  for (const child of element.children) {
    if (typeof child !== "string" && child.name === name) return child;
  }
  return undefined;
}

/** First descendant with this name, depth first. */
export function findDescendant(element: XmlElement, name: string): XmlElement | undefined {
  for (const child of element.children) {
    if (typeof child === "string") continue;
    if (child.name === name) return child;
    const found = findDescendant(child, name);
    if (found) return found;
  }
  return undefined;
}

export function textOf(element: XmlElement): string {
  let text = "";
  for (const child of element.children) text += typeof child === "string" ? child : textOf(child);
  return text;
}

// ---- Writing helpers ----

// XML 1.0 forbids most C0 control characters, lone surrogates and U+FFFE/U+FFFF.
const invalidXmlChars = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** The text without the characters XML can't hold, which is what gets written of it. */
export const writableText = (text: string): string => text.replace(invalidXmlChars, "");

/** What is written as it is: text without a character that is escaped or left out. Most text is, so it is looked at once and not copied. */
const plain = /^[^\u0000-\u0008\t\n\u000B\u000C\r\u000E-\u001F&<>"\uD800-\uDFFF\uFFFE\uFFFF]*$/;

export function escapeText(text: string): string {
  if (plain.test(text)) return text;
  return writableText(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeAttr(text: string): string {
  if (plain.test(text)) return text;
  return escapeText(text).replace(/"/g, "&quot;").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;").replace(/\t/g, "&#9;");
}

/** Writes one element. `children` is already-serialized XML; attributes with undefined values are left out. */
export function el(name: string, attrs?: Readonly<Record<string, string | number | undefined>>, children?: string): string {
  let out = `<${name}`;
  if (attrs) {
    for (const key of Object.keys(attrs)) {
      const value = attrs[key];
      if (value !== undefined) out += ` ${key}="${typeof value === "number" ? value : escapeAttr(value)}"`;
    }
  }
  return children === undefined || children === "" ? `${out}/>` : `${out}>${children}</${name}>`;
}

export const xmlDeclaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
