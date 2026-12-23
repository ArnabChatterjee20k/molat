// Test helpers: build documents, strip ids for comparison, pack hand-written parts into a .docx.
import { strToU8, unzipSync, strFromU8, zipSync } from "fflate";
import type { Block, Doc, Inline, Mark } from "@molat/engine";

let counter = 0;
const nextId = () => `b${++counter}`;

export const text = (value: string, ...marks: Mark[]): Inline => (marks.length > 0 ? { text: value, marks } : { text: value });
export const bold: Mark = { type: "bold" };
export const italic: Mark = { type: "italic" };
export const underline: Mark = { type: "underline" };
export const strike: Mark = { type: "strike" };
export const code: Mark = { type: "code" };
export const sub: Mark = { type: "subscript" };
export const sup: Mark = { type: "superscript" };
export const link = (href: string): Mark => ({ type: "link", attrs: { href } });
export const highlight = (color: string | null): Mark => ({ type: "highlight", attrs: { color } });
export const hardBreak: Inline = { type: "hard_break" };

export const p = (...content: Inline[]): Block => ({ id: nextId(), type: "paragraph", content });
export const h = (level: number, ...content: Inline[]): Block => ({ id: nextId(), type: "heading", attrs: { level }, content });
export const codeBlock = (value: string, language: string | null = null): Block => ({
  id: nextId(),
  type: "code_block",
  attrs: { language },
  content: value ? [{ text: value }] : [],
});
export const hr = (): Block => ({ id: nextId(), type: "horizontal_rule" });
export const image = (src: string, alt: string | null, width: number, height: number): Block => ({
  id: nextId(),
  type: "image",
  attrs: { src, alt, width, height },
});
export const quote = (...children: Block[]): Block => ({ id: nextId(), type: "blockquote", children });
export const li = (...children: Block[]): Block => ({ id: nextId(), type: "list_item", children });
export const task = (checked: boolean, ...children: Block[]): Block => ({ id: nextId(), type: "task_item", attrs: { checked }, children });
export const ul = (...items: Block[]): Block => ({ id: nextId(), type: "bullet_list", children: items });
export const ol = (...items: Block[]): Block => ({ id: nextId(), type: "ordered_list", children: items });
export const tasks = (...items: Block[]): Block => ({ id: nextId(), type: "task_list", children: items });
export const doc = (...blocks: Block[]): Doc => ({ blocks });

/**
 * The document without block ids, for comparing structure. A table cell's `column` is the id of a `table_column` of its
 * table; it is replaced by that column's position, written `c0`, `c1`…
 */
export function withoutIds(value: Doc): unknown {
  const strip = (block: Block, columns: ReadonlyMap<string, string>): unknown => {
    const { id: _id, children, attrs, ...rest } = block;
    const own = block.type === "table" ? new Map((children ?? []).filter((child) => child.type === "table_column").map((child, index): [string, string] => [child.id, `c${index}`])) : columns;
    const column = attrs?.column;
    const cleanAttrs = typeof column === "string" ? { ...attrs, column: columns.get(column) ?? column } : attrs;
    return { ...rest, ...(cleanAttrs ? { attrs: cleanAttrs } : {}), ...(children ? { children: children.map((child) => strip(child, own)) } : {}) };
  };
  return value.blocks.map((block) => strip(block, new Map()));
}

/** A 1×1 PNG. */
export const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
export const pngDataUrl = `data:image/png;base64,${pngBase64}`;
export const pngBytes = Uint8Array.from(atob(pngBase64), (c) => c.charCodeAt(0));

export function unzipText(file: Uint8Array): Record<string, string> {
  const files = unzipSync(file);
  const out: Record<string, string> = {};
  for (const [name, bytes] of Object.entries(files)) if (/\.(xml|rels)$/.test(name)) out[name] = strFromU8(bytes);
  return out;
}

/** One element per line, indented, for readable golden files. `<w:t>` content stays on its line. */
export function prettyXml(xml: string): string {
  const lines = xml.replace(/></g, ">\n<").split("\n");
  let depth = 0;
  const out: string[] = [];
  for (const line of lines) {
    const isClosing = line.startsWith("</");
    const isOpening = line.startsWith("<") && !isClosing && !line.startsWith("<?") && !line.endsWith("/>") && !/<\/[^>]+>$/.test(line);
    if (isClosing) depth--;
    out.push("  ".repeat(Math.max(depth, 0)) + line);
    if (isOpening) depth++;
  }
  return out.join("\n") + "\n";
}

export const wordNamespaces =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" ' +
  'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" ' +
  'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
  'xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" mc:Ignorable="w14"';

const relNs = "http://schemas.openxmlformats.org/package/2006/relationships";
const officeRel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

export interface FixtureParts {
  /** Inner XML of `<w:body>`. */
  readonly body: string;
  readonly styles?: string;
  readonly numbering?: string;
  /** Extra relationships of the main document: id → [type suffix, target, external?]. */
  readonly rels?: Readonly<Record<string, readonly [string, string, boolean?]>>;
  readonly media?: Readonly<Record<string, Uint8Array>>;
  /** Main document path, to check that it is found through `_rels/.rels`. */
  readonly mainPath?: string;
  /** Namespace declarations for the document root; defaults to Word's prefixes. */
  readonly namespaces?: string;
  readonly rootName?: string;
}

/** Packs hand-written WordprocessingML into a .docx, the way Word lays out a package. */
export function buildDocx(parts: FixtureParts): Uint8Array {
  const mainPath = parts.mainPath ?? "word/document.xml";
  const dir = mainPath.slice(0, mainPath.lastIndexOf("/") + 1);
  const name = mainPath.slice(dir.length);
  const rels: string[] = [];
  if (parts.styles) rels.push(`<Relationship Id="rIdStyles" Type="${officeRel}/styles" Target="styles.xml"/>`);
  if (parts.numbering) rels.push(`<Relationship Id="rIdNumbering" Type="${officeRel}/numbering" Target="numbering.xml"/>`);
  for (const [id, [type, target, isExternal]] of Object.entries(parts.rels ?? {})) {
    rels.push(`<Relationship Id="${id}" Type="${officeRel}/${type}" Target="${target}"${isExternal ? ' TargetMode="External"' : ""}/>`);
  }
  const root = parts.rootName ?? "w";
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/${mainPath}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${relNs}"><Relationship Id="rId1" Type="${officeRel}/officeDocument" Target="${mainPath}"/></Relationships>`),
    [mainPath]: strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<${root}:document ${parts.namespaces ?? wordNamespaces}><${root}:body>${parts.body}</${root}:body></${root}:document>`,
    ),
    [`${dir}_rels/${name}.rels`]: strToU8(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${relNs}">${rels.join("")}</Relationships>`),
  };
  if (parts.styles) files[`${dir}styles.xml`] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><w:styles ${wordNamespaces}>${parts.styles}</w:styles>`);
  if (parts.numbering) files[`${dir}numbering.xml`] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><w:numbering ${wordNamespaces}>${parts.numbering}</w:numbering>`);
  for (const [path, bytes] of Object.entries(parts.media ?? {})) files[path] = bytes;
  return zipSync(files);
}

/**
 * A package whose central directory lists `copies` extra entries that all point at one entry of `size` bytes, stored
 * (level 0) or deflated, and declare their unpacked size as 0.
 */
export function sharedEntries(base: Uint8Array, size: number, copies: number, level: 0 | 9 = 0): Uint8Array {
  const files: Record<string, Uint8Array | [Uint8Array, { level: 0 | 9 }]> = { ...unzipSync(base) };
  files["big.xml"] = [new Uint8Array(size).fill(0x20), { level }];
  const zip = zipSync(files);
  const view = new DataView(zip.buffer);
  let end = zip.length - 22;
  while (view.getUint32(end, true) !== 0x06054b50) end--;
  const count = view.getUint16(end + 10, true);
  const cdSize = view.getUint32(end + 12, true);
  const cdOffset = view.getUint32(end + 16, true);
  let pos = cdOffset;
  let bigRecord: Uint8Array | undefined;
  for (let i = 0; i < count; i++) {
    const nameLength = view.getUint16(pos + 28, true);
    const length = 46 + nameLength + view.getUint16(pos + 30, true) + view.getUint16(pos + 32, true);
    if (new TextDecoder().decode(zip.subarray(pos + 46, pos + 46 + nameLength)) === "big.xml") {
      view.setUint32(pos + 24, 0, true);
      bigRecord = zip.slice(pos, pos + 46);
    }
    pos += length;
  }
  const extra = Array.from({ length: copies }, (_, i) => {
    const name = strToU8(`d${i}.xml`);
    const record = new Uint8Array(46 + name.length);
    record.set(bigRecord!);
    const recordView = new DataView(record.buffer);
    recordView.setUint16(28, name.length, true);
    recordView.setUint16(30, 0, true);
    recordView.setUint16(32, 0, true);
    record.set(name, 46);
    return record;
  });
  const extraLength = extra.reduce((sum, record) => sum + record.length, 0);
  const out = new Uint8Array(cdOffset + cdSize + extraLength + 22);
  out.set(zip.subarray(0, cdOffset + cdSize));
  let at = cdOffset + cdSize;
  for (const record of extra) {
    out.set(record, at);
    at += record.length;
  }
  out.set(zip.subarray(end, end + 22), at);
  const outView = new DataView(out.buffer);
  outView.setUint16(at + 8, count + copies, true);
  outView.setUint16(at + 10, count + copies, true);
  outView.setUint32(at + 12, cdSize + extraLength, true);
  return out;
}

/**
 * The same package with a Zip64 end of central directory, the way writers that always use Zip64 lay it out.
 * With `decoyCount`, the 32-bit end record stays plain and lists only that many entries, while the Zip64 record lists
 * them all.
 */
export function withZip64End(zip: Uint8Array, decoyCount?: number): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.length - 22;
  while (view.getUint32(end, true) !== 0x06054b50) end--;
  const count = view.getUint16(end + 10, true);
  const cdSize = view.getUint32(end + 12, true);
  const cdOffset = view.getUint32(end + 16, true);
  const out = new Uint8Array(end + 56 + 20 + 22);
  out.set(zip.subarray(0, end));
  const o = new DataView(out.buffer);
  const zip64End = end;
  o.setUint32(zip64End, 0x06064b50, true);
  o.setUint32(zip64End + 4, 44, true); // size of the rest of the record
  o.setUint16(zip64End + 12, 45, true);
  o.setUint16(zip64End + 14, 45, true);
  o.setUint32(zip64End + 24, count, true);
  o.setUint32(zip64End + 32, count, true);
  o.setUint32(zip64End + 40, cdSize, true);
  o.setUint32(zip64End + 48, cdOffset, true);
  const locator = zip64End + 56;
  o.setUint32(locator, 0x07064b50, true);
  o.setUint32(locator + 8, zip64End, true);
  o.setUint32(locator + 16, 1, true);
  const eocd = locator + 20;
  o.setUint32(eocd, 0x06054b50, true);
  if (decoyCount === undefined) {
    o.setUint16(eocd + 8, 0xffff, true);
    o.setUint16(eocd + 10, 0xffff, true);
    o.setUint32(eocd + 12, 0xffffffff, true);
    o.setUint32(eocd + 16, 0xffffffff, true);
  } else {
    o.setUint16(eocd + 8, decoyCount, true);
    o.setUint16(eocd + 10, decoyCount, true);
    o.setUint32(eocd + 12, cdSize, true);
    o.setUint32(eocd + 16, cdOffset, true);
  }
  return out;
}

/** Number of entries in a zip's central directory, from its end record. */
export function entryCount(zip: Uint8Array): number {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.length - 22;
  while (view.getUint32(end, true) !== 0x06054b50) end--;
  return view.getUint16(end + 10, true);
}

/**
 * One dynamic-Huffman deflate block that expands about 1032×: a literal, then `copies` copies of length 258 at
 * distance 1, each coded in 2 bits.
 */
export function expandingDeflateBlock(copies: number): Uint8Array {
  const bytes: number[] = [];
  let bit = 0;
  let current = 0;
  const put = (value: number, count: number) => {
    for (let i = 0; i < count; i++) {
      current |= ((value >> i) & 1) << bit;
      if (++bit === 8) {
        bytes.push(current);
        bit = 0;
        current = 0;
      }
    }
  };
  // Huffman codes go most significant bit first.
  const code = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) put((value >> i) & 1, 1);
  };
  put(1, 1); // last block
  put(2, 2); // dynamic Huffman
  put(286 - 257, 5); // HLIT: symbols up to 285
  put(0, 5); // HDIST: one distance code
  put(18 - 4, 4); // HCLEN: code length codes up to symbol 1 in the permuted order
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1];
  const codeLengthLengths: Record<number, number> = { 18: 1, 1: 2, 2: 2 };
  for (const symbol of order) put(codeLengthLengths[symbol] ?? 0, 3);
  // Code-length codes: 18 → 0, 1 → 10, 2 → 11.
  const zeros = (count: number) => {
    code(0, 1);
    put(count - 11, 7);
  };
  const length = (value: 1 | 2) => code(value === 1 ? 0b10 : 0b11, 2);
  zeros(65); // literals 0-64
  length(2); // 'A'
  zeros(138); // 66-203
  zeros(52); // 204-255
  length(2); // end of block
  zeros(28); // 257-284
  length(1); // 285: length 258
  length(1); // distance code 0: distance 1
  // Literal/length codes: 285 → 0, 'A' → 10, end → 11. Distance 0 → 0.
  code(0b10, 2);
  for (let i = 0; i < copies; i++) {
    code(0, 1);
    code(0, 1);
  }
  code(0b11, 2);
  if (bit > 0) bytes.push(current);
  return Uint8Array.from(bytes);
}

/** A zip with one deflated entry, written byte by byte, that declares `declaredSize` unpacked bytes. */
export function zipWithDeflatedEntry(base: Uint8Array, name: string, deflated: Uint8Array, declaredSize: number): Uint8Array {
  const files: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = { ...unzipSync(base) };
  // Store a placeholder of the right length, then patch its method and sizes in both headers.
  files[name] = [deflated, { level: 0 }];
  const zip = zipSync(files);
  const view = new DataView(zip.buffer);
  for (let at = 0; at + 4 <= zip.length; at++) {
    const signature = view.getUint32(at, true);
    const isLocal = signature === 0x04034b50;
    const isCentral = signature === 0x02014b50;
    if (!isLocal && !isCentral) continue;
    const nameAt = at + (isLocal ? 30 : 46);
    const nameLength = view.getUint16(at + (isLocal ? 26 : 28), true);
    if (new TextDecoder().decode(zip.subarray(nameAt, nameAt + nameLength)) !== name) continue;
    const fields = at + (isLocal ? 0 : 2);
    view.setUint16(fields + 8, 8, true); // deflate
    view.setUint32(fields + 22, declaredSize, true);
  }
  return zip;
}

export const odfNamespaces =
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" ' +
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" ' +
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" ' +
  'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0"';

export interface OdtFixtureParts {
  /** Inner XML of `<office:text>`. */
  readonly body: string;
  readonly automaticStyles?: string;
  readonly fonts?: string;
  /** Inner XML of `<office:styles>` in styles.xml. */
  readonly styles?: string;
  readonly files?: Readonly<Record<string, Uint8Array>>;
}

/** Packs hand-written OpenDocument XML into an .odt, the way LibreOffice lays out a package. */
export function buildOdt({ body, automaticStyles = "", fonts = "", styles = "", files = {} }: OdtFixtureParts): Uint8Array {
  const xml = (root: string, inner: string) => strToU8(`<?xml version="1.0" encoding="UTF-8"?>\n<office:${root} ${odfNamespaces} office:version="1.3">${inner}</office:${root}>`);
  return zipSync({
    mimetype: [strToU8("application/vnd.oasis.opendocument.text"), { level: 0 }],
    "content.xml": xml("document-content", `<office:font-face-decls>${fonts}</office:font-face-decls><office:automatic-styles>${automaticStyles}</office:automatic-styles><office:body><office:text>${body}</office:text></office:body>`),
    "styles.xml": xml("document-styles", `<office:styles>${styles}</office:styles>`),
    ...files,
  });
}
