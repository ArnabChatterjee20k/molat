// Writing laid-out pages as a PDF file: content streams, images, links, outline, structure tree and metadata.
import { encodeText } from "../fonts/faces.ts";
import type { Face } from "../fonts/faces.ts";
import { deflate } from "../flate.ts";
import type { PdfImage } from "../image.ts";
import type { Fragment, StructNode } from "../layout/blocks.ts";
import type { LinkTarget, Paint, Rgb } from "../layout/paint.ts";
import { writeFonts } from "./fonts.ts";
import { byteString, latin1, name, num, PdfFile, ref, textString } from "./syntax.ts";

/** A fragment on a page; `top` counts down from the page's top edge, after `space` above it. */
export interface PageItem {
  readonly fragment: Fragment;
  readonly top: number;
  readonly space: number;
}

export interface DocumentMetadata {
  readonly title?: string | undefined;
  readonly author?: string | undefined;
  readonly subject?: string | undefined;
  readonly keywords?: string | undefined;
  readonly lang: string;
  readonly creationDate?: Date | undefined;
}

export interface DocumentInput {
  readonly width: number;
  readonly height: number;
  readonly pages: readonly (readonly PageItem[])[];
  readonly root: StructNode;
  readonly faces: readonly Face[];
  /** Images in the order paints refer to them, decoded one at a time as they are written. */
  readonly images: readonly (() => Promise<PdfImage | null>)[];
  /** Called for an image whose data turns out unreadable; a plain box fills its place. */
  readonly onImageUnreadable?: ((index: number) => void) | undefined;
  readonly metadata: DocumentMetadata;
}

interface MarkedContent {
  readonly page: number;
  readonly mcid: number;
}

interface PageLink {
  readonly rect: readonly number[];
  readonly target: LinkTarget;
}

interface OutlineEntry {
  readonly level: number;
  readonly title: string;
  readonly page: number;
  readonly y: number;
  readonly children: OutlineEntry[];
}

/** How many pages are compressed at the same time. */
const pagesAtOnce = 16;

/** A page of fewer characters is written as it is: a compressor for each page takes longer than laying the page out, and saves about 50 bytes. */
const minCompressedLength = 256;

export async function writeDocument(input: DocumentInput): Promise<Uint8Array> {
  const file = new PdfFile();
  const catalog = file.allocate();
  const pagesRoot = file.allocate();
  const pageIds = input.pages.map(() => file.allocate());
  const marks = new Map<StructNode, MarkedContent[]>();
  const parentTree: StructNode[][] = [];
  const anchors = new Map<string, { page: number; y: number }>();
  const outline: OutlineEntry[] = [];
  const linksByPage: PageLink[][] = [];

  // Content first: drawing text records which glyphs each font needs.
  const contents: string[] = [];
  input.pages.forEach((items, pageIndex) => {
    const ops: string[] = [];
    const nodesByMcid: StructNode[] = [];
    const links: PageLink[] = [];
    const pdfY = (top: number) => input.height - top;
    for (const item of items) {
      const { fragment, top } = item;
      for (const id of fragment.anchors) if (!anchors.has(id)) anchors.set(id, { page: pageIndex, y: pdfY(top) });
      for (const { level, title, y } of fragment.headings ?? []) addOutlineEntry(outline, { level, title, page: pageIndex, y: pdfY(top + y - item.space / 2), children: [] });
      const bars: Paint[] = fragment.quoteBars.map((bar) => ({
        kind: "line",
        x1: bar.x,
        y1: bar.joinsAbove ? -item.space : 0,
        x2: bar.x,
        y2: fragment.height,
        width: 2.5,
        color: bar.color,
        isArtifact: true,
      }));
      if (bars.length > 0) ops.push(artifact(bars, top, input.height));
      for (const layer of fragment.layers) {
        if (layer.paints.length === 0) continue;
        let i = 0;
        while (i < layer.paints.length) {
          const isArtifact = layer.node === null || layer.paints[i]!.isArtifact;
          let j = i;
          while (j < layer.paints.length && (layer.node === null || layer.paints[j]!.isArtifact) === isArtifact) j++;
          const group = layer.paints.slice(i, j);
          if (isArtifact) ops.push(artifact(group, top, input.height));
          else {
            const node = layer.node!;
            const mcid = nodesByMcid.length;
            nodesByMcid.push(node);
            const list = marks.get(node) ?? [];
            list.push({ page: pageIndex, mcid });
            marks.set(node, list);
            ops.push(`${name(node.role)} <</MCID ${mcid}>> BDC\n${group.map((paint) => paintOps(paint, top, input.height)).join("\n")}\nEMC`);
          }
          i = j;
        }
      }
      for (const link of fragment.links) {
        const x1 = link.x;
        const y1 = pdfY(top + link.y + link.height);
        links.push({ rect: [x1, y1, x1 + link.width, y1 + link.height], target: link.target });
      }
    }
    parentTree.push(nodesByMcid);
    linksByPage.push(links);
    contents.push(ops.join("\n"));
  });

  const fontIds = await writeFonts(file, input.faces, (image) => writeImage(file, image));
  const imageIds = await writeImages(file, input.images, input.onImageUnreadable);

  let resources = "<<";
  if (fontIds.size > 0) resources += ` /Font <<${[...fontIds].map(([resource, id]) => ` ${name(resource)} ${ref(id)}`).join("")}>>`;
  if (imageIds.length > 0) resources += ` /XObject <<${imageIds.map((id, index) => ` /Im${index + 1} ${ref(id)}`).join("")}>>`;
  resources += ">>";
  const resourcesId = file.add(resources);

  let compressed: Uint8Array[] = [];
  for (let pageIndex = 0; pageIndex < input.pages.length; pageIndex++) {
    const inBatch = pageIndex % pagesAtOnce;
    if (inBatch === 0) compressed = await Promise.all(contents.slice(pageIndex, pageIndex + pagesAtOnce).map((page) => (page.length < minCompressedLength ? latin1(page) : deflate(latin1(page)))));
    const content = file.allocate();
    file.setStream(content, contents[pageIndex]!.length < minCompressedLength ? "" : " /Filter /FlateDecode", compressed[inBatch]!);
    const annots: number[] = [];
    for (const link of linksByPage[pageIndex]!) {
      let action: string;
      if ("uri" in link.target) action = `/A <</S /URI /URI ${byteString(link.target.uri)}>>`;
      else {
        const anchor = anchors.get(link.target.blockId);
        if (!anchor) continue;
        action = `/Dest [${ref(pageIds[anchor.page]!)} /XYZ null ${num(anchor.y)} null]`;
      }
      annots.push(file.add(`<</Type /Annot /Subtype /Link /Rect [${link.rect.map(num).join(" ")}] /Border [0 0 0] ${action}>>`));
    }
    file.set(
      pageIds[pageIndex]!,
      `<</Type /Page /Parent ${ref(pagesRoot)} /MediaBox [0 0 ${num(input.width)} ${num(input.height)}]` +
        ` /Resources ${ref(resourcesId)} /Contents ${ref(content)} /StructParents ${pageIndex} /Tabs /S` +
        (annots.length > 0 ? ` /Annots [${annots.map(ref).join(" ")}]` : "") +
        ">>",
    );
  }
  file.set(pagesRoot, `<</Type /Pages /Kids [${pageIds.map(ref).join(" ")}] /Count ${pageIds.length}>>`);

  const structTreeRoot = writeStructTree(file, input.root, marks, parentTree, pageIds);
  const outlines = writeOutline(file, outline, pageIds);
  const { metadata } = input;
  file.set(
    catalog,
    `<</Type /Catalog /Pages ${ref(pagesRoot)} /Lang ${textString(metadata.lang)}` +
      ` /MarkInfo <</Marked true>> /StructTreeRoot ${ref(structTreeRoot)}` +
      ` /ViewerPreferences <</DisplayDocTitle true>>` +
      (outlines ? ` /Outlines ${ref(outlines)} /PageMode /UseOutlines` : "") +
      ">>",
  );

  let info = "<</Producer (Molat)";
  if (metadata.title) info += ` /Title ${textString(metadata.title)}`;
  if (metadata.author) info += ` /Author ${textString(metadata.author)}`;
  if (metadata.subject) info += ` /Subject ${textString(metadata.subject)}`;
  if (metadata.keywords) info += ` /Keywords ${textString(metadata.keywords)}`;
  if (metadata.creationDate) info += ` /CreationDate ${pdfDate(metadata.creationDate)}`;
  info += ">>";
  const infoId = file.add(info);
  return file.toBytes(`/Root ${ref(catalog)} /Info ${ref(infoId)}`);
}

function artifact(paints: readonly Paint[], top: number, pageHeight: number): string {
  return `/Artifact BMC\n${paints.map((paint) => paintOps(paint, top, pageHeight)).join("\n")}\nEMC`;
}

const rgb = (color: Rgb) => color.map(num).join(" ");

/** Drawing operators for one paint of a fragment whose top is `top` points below the page's top edge. */
function paintOps(paint: Paint, top: number, pageHeight: number): string {
  const y = (offset: number) => num(pageHeight - top - offset);
  switch (paint.kind) {
    case "text": {
      const { face, fakeBold, fakeItalic } = paint.choice;
      // A rotated run reads bottom to top: `x` is where its baseline stands and `baseline` is where it starts.
      const matrix = paint.isRotated ? `0 1 -1 0 ${num(paint.x)} ${y(paint.baseline)} Tm` : `1 0 ${fakeItalic ? "0.2" : "0"} 1 ${num(paint.x)} ${y(paint.baseline)} Tm`;
      const show = `BT ${name(face.resourceName)} ${num(paint.size)} Tf ${rgb(paint.color)} rg ${matrix} <${encodeText(face, paint.text)}> Tj ET`;
      // A missing bold face is drawn by also stroking the outlines.
      return fakeBold ? `q ${rgb(paint.color)} RG ${num(paint.size * 0.035)} w 2 Tr ${show} Q` : show;
    }
    case "rect":
      return `${rgb(paint.color)} rg ${num(paint.x)} ${y(paint.y + paint.height)} ${num(paint.width)} ${num(paint.height)} re f`;
    case "box":
      return `q ${rgb(paint.color)} RG ${num(paint.lineWidth)} w ${num(paint.x)} ${y(paint.y + paint.height)} ${num(paint.width)} ${num(paint.height)} re S Q`;
    case "line":
      return `q ${rgb(paint.color)} RG ${num(paint.width)} w ${num(paint.x1)} ${y(paint.y1)} m ${num(paint.x2)} ${y(paint.y2)} l S Q`;
    case "path": {
      const [first, ...rest] = paint.points;
      if (!first) return "";
      const segments = rest.map(([px, py]) => `${num(px)} ${y(py)} l`).join(" ");
      return `q ${rgb(paint.color)} RG ${num(paint.width)} w 1 J 1 j ${num(first[0])} ${y(first[1])} m ${segments} S Q`;
    }
    case "ellipse": {
      // Four Bézier arcs; 0.5523 places the control points of a quarter circle.
      const rx = paint.width / 2;
      const ry = paint.height / 2;
      const cx = paint.x + rx;
      const cy = pageHeight - top - (paint.y + ry);
      const kx = rx * 0.5523;
      const ky = ry * 0.5523;
      const p = (px: number, py: number) => `${num(px)} ${num(py)}`;
      const path =
        `${p(cx + rx, cy)} m ${p(cx + rx, cy + ky)} ${p(cx + kx, cy + ry)} ${p(cx, cy + ry)} c ` +
        `${p(cx - kx, cy + ry)} ${p(cx - rx, cy + ky)} ${p(cx - rx, cy)} c ` +
        `${p(cx - rx, cy - ky)} ${p(cx - kx, cy - ry)} ${p(cx, cy - ry)} c ` +
        `${p(cx + kx, cy - ry)} ${p(cx + rx, cy - ky)} ${p(cx + rx, cy)} c`;
      return paint.isFilled ? `${rgb(paint.color)} rg ${path} f` : `q ${rgb(paint.color)} RG 0.7 w ${path} S Q`;
    }
    case "shape": {
      const path = paint.steps
        .map((step) => {
          if (step[0] === "h") return "h";
          if (step[0] === "c") return `${num(step[1])} ${y(step[2])} ${num(step[3])} ${y(step[4])} ${num(step[5])} ${y(step[6])} c`;
          return `${num(step[1])} ${y(step[2])} ${step[0]}`;
        })
        .join(" ");
      if (!paint.fill && !paint.stroke) return "";
      const colors = `${paint.fill ? `${rgb(paint.fill)} rg ` : ""}${paint.stroke ? `${rgb(paint.stroke)} RG ${num(paint.lineWidth)} w ${paint.isRound ? "1 J 1 j " : ""}` : ""}`;
      const operator = paint.fill && paint.stroke ? (paint.isEvenOdd ? "B*" : "B") : paint.fill ? (paint.isEvenOdd ? "f*" : "f") : "S";
      return `q ${colors}${path} ${operator} Q`;
    }
    case "image":
      return `q ${num(paint.width)} 0 0 ${num(paint.height)} ${num(paint.x)} ${y(paint.y + paint.height)} cm /Im${paint.image + 1} Do Q`;
  }
}

/** A one-pixel image in the placeholder fill color, drawn where an image's data couldn't be read. */
const unreadableImage: PdfImage = { kind: "pixels", width: 1, height: 1, components: 1, bitsPerComponent: 8, samples: Uint8Array.of(0xf3), palette: null, alpha: null };

/**
 * An image's alpha as soft-mask samples: packed one bit a pixel when every pixel is either opaque or clear (always so
 * for PNG color keys, and for most palettes), since deflating a run of 0 and 255 bytes is slow and the result larger.
 */
export function softMask(alpha: Uint8Array, width: number, height: number): { bits: 1 | 8; bytes: Uint8Array } {
  for (let i = 0; i < alpha.length; i++) if (alpha[i] !== 0 && alpha[i] !== 255) return { bits: 8, bytes: alpha };
  const stride = Math.ceil(width / 8);
  const bytes = new Uint8Array(stride * height);
  for (let y = 0, i = 0; y < height; y++) {
    const row = y * stride;
    for (let x = 0; x < width; x++, i++) if (alpha[i]) bytes[row + (x >> 3)]! |= 0x80 >> (x & 7);
  }
  return { bits: 1, bytes };
}

/** An indexed color space over RGB, with the palette written inline. */
function indexedSpace(palette: Uint8Array): string {
  return `[/Indexed /DeviceRGB ${palette.length / 3 - 1} <${[...palette].map((byte) => byte.toString(16).padStart(2, "0")).join("")}>]`;
}

/** Decodes and writes each image in turn, so only one decoded image is in memory at a time. */
async function writeImages(file: PdfFile, images: DocumentInput["images"], onUnreadable: DocumentInput["onImageUnreadable"]): Promise<number[]> {
  const ids: number[] = [];
  for (const [index, decode] of images.entries()) {
    let image = await decode();
    if (!image) {
      image = unreadableImage;
      onUnreadable?.(index);
    }
    ids.push(await writeImage(file, image));
  }
  return ids;
}

async function writeImage(file: PdfFile, image: PdfImage): Promise<number> {
  const id = file.allocate();
  const size = ` /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /BitsPerComponent ${image.kind === "jpeg" ? 8 : image.bitsPerComponent}`;
  if (image.kind === "png-data") {
    // The PNG's zlib data as it is; the predictor tells the reader to undo PNG row filters.
    const space = image.palette ? indexedSpace(image.palette) : image.colors === 1 ? "/DeviceGray" : "/DeviceRGB";
    const parms = `<</Predictor 15 /Colors ${image.colors} /BitsPerComponent ${image.bitsPerComponent} /Columns ${image.width}>>`;
    file.setStream(id, `${size} /ColorSpace ${space} /Filter /FlateDecode /DecodeParms ${parms}`, image.data);
  } else if (image.kind === "jpeg") {
    const space = image.components === 1 ? "/DeviceGray" : image.components === 3 ? "/DeviceRGB" : "/DeviceCMYK";
    const decode = image.isInverted ? " /Decode [1 0 1 0 1 0 1 0]" : "";
    file.setStream(id, `${size} /ColorSpace ${space}${decode} /Filter /DCTDecode`, image.bytes);
  } else {
    // Samples and alpha are deflated at the same time, on separate threads where the platform has them.
    const soft = image.alpha ? softMask(image.alpha, image.width, image.height) : null;
    const [samples, alpha] = await Promise.all([deflate(image.samples), soft ? deflate(soft.bytes) : null]);
    let mask = "";
    if (soft && alpha) {
      const maskId = file.allocate();
      file.setStream(maskId, ` /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /BitsPerComponent ${soft.bits} /ColorSpace /DeviceGray /Filter /FlateDecode`, alpha);
      mask = ` /SMask ${ref(maskId)}`;
    }
    const space = image.palette ? indexedSpace(image.palette) : image.components === 1 ? "/DeviceGray" : "/DeviceRGB";
    file.setStream(id, `${size} /ColorSpace ${space}${mask} /Filter /FlateDecode`, samples);
  }
  return id;
}

/** Nests an entry under the last entry of a lower level, the way headings nest. */
function addOutlineEntry(entries: OutlineEntry[], entry: OutlineEntry): void {
  const last = entries[entries.length - 1];
  if (last && last.level < entry.level) addOutlineEntry(last.children, entry);
  else entries.push(entry);
}

function writeOutline(file: PdfFile, entries: readonly OutlineEntry[], pageIds: readonly number[]): number | undefined {
  if (entries.length === 0) return undefined;
  const root = file.allocate();
  const count = writeOutlineLevel(file, entries, root, pageIds);
  file.set(root, `<</Type /Outlines /First ${ref(count.first)} /Last ${ref(count.last)} /Count ${count.total}>>`);
  return root;
}

/** Writes one level of outline items. All items start open, so each counts every entry below it. */
function writeOutlineLevel(
  file: PdfFile,
  entries: readonly OutlineEntry[],
  parent: number,
  pageIds: readonly number[],
): { first: number; last: number; total: number } {
  const ids = entries.map(() => file.allocate());
  let total = entries.length;
  entries.forEach((entry, index) => {
    let dict = `<</Title ${textString(entry.title || "Untitled")} /Parent ${ref(parent)}`;
    if (index > 0) dict += ` /Prev ${ref(ids[index - 1]!)}`;
    if (index < ids.length - 1) dict += ` /Next ${ref(ids[index + 1]!)}`;
    if (entry.children.length > 0) {
      const below = writeOutlineLevel(file, entry.children, ids[index]!, pageIds);
      dict += ` /First ${ref(below.first)} /Last ${ref(below.last)} /Count ${below.total}`;
      total += below.total;
    }
    dict += ` /Dest [${ref(pageIds[entry.page]!)} /XYZ null ${num(entry.y)} null]>>`;
    file.set(ids[index]!, dict);
  });
  return { first: ids[0]!, last: ids[ids.length - 1]!, total };
}

function writeStructTree(
  file: PdfFile,
  root: StructNode,
  marks: ReadonlyMap<StructNode, readonly MarkedContent[]>,
  parentTree: readonly (readonly StructNode[])[],
  pageIds: readonly number[],
): number {
  const treeRoot = file.allocate();
  // Explicit stacks throughout, so the tree's depth never touches the call stack.
  // Preorder list of nodes, then a reverse pass marks which ones hold content (themselves or below).
  const order: StructNode[] = [];
  const stack: StructNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    order.push(node);
    for (let k = node.children.length - 1; k >= 0; k--) stack.push(node.children[k]!);
  }
  const hasContent = new Set<StructNode>();
  for (let k = order.length - 1; k >= 0; k--) {
    const node = order[k]!;
    if ((marks.get(node)?.length ?? 0) > 0 || node.children.some((childNode) => hasContent.has(childNode))) hasContent.add(node);
  }
  // Ids in preorder, so every element can name its parent and children when written.
  const ids = new Map<StructNode, number>();
  for (const node of order) if (node === root || hasContent.has(node)) ids.set(node, file.allocate());
  const parents = new Map<StructNode, number>([[root, treeRoot]]);
  for (const node of order) {
    const id = ids.get(node);
    if (id === undefined) continue;
    const kids: string[] = [];
    for (const mark of marks.get(node) ?? []) kids.push(`<</Type /MCR /Pg ${ref(pageIds[mark.page]!)} /MCID ${mark.mcid}>>`);
    for (const childNode of node.children) {
      const childId = ids.get(childNode);
      if (childId === undefined) continue;
      kids.push(ref(childId));
      parents.set(childNode, id);
    }
    const alt = node.alt ? ` /Alt ${textString(node.alt)}` : "";
    file.set(id, `<</Type /StructElem /S ${name(node.role)} /P ${ref(parents.get(node)!)}${alt} /K [${kids.join(" ")}]>>`);
  }
  const document = ids.get(root)!;
  const nums = parentTree.map((nodes, page) => `${page} [${nodes.map((node) => ref(ids.get(node)!)).join(" ")}]`).join(" ");
  const parentTreeId = file.add(`<</Nums [${nums}]>>`);
  file.set(treeRoot, `<</Type /StructTreeRoot /K ${ref(document)} /ParentTree ${ref(parentTreeId)} /ParentTreeNextKey ${parentTree.length}>>`);
  return treeRoot;
}

function pdfDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `(D:${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z)`;
}
