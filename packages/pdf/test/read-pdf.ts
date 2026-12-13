// Reads a PDF back with pdf.js, an independent reader, and collects what the structural tests check.
import { inflateSync } from "node:zlib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

export interface ReadPdf {
  readonly pageCount: number;
  /** Text of each page, one line per text line, in content order. */
  readonly pageTexts: string[];
  readonly text: string;
  readonly links: { page: number; url?: string; destPage?: number; rect: number[] }[];
  readonly outline: OutlineItem[];
  readonly info: Record<string, unknown>;
  readonly lang: string | null;
  readonly pageSize: { width: number; height: number };
  /** Structure tree roles of each page, depth first. */
  readonly structRoles: string[][];
  /** Alt text of figures, from the structure tree. */
  readonly figureAlts: string[];
}

export interface OutlineItem {
  readonly title: string;
  readonly page: number;
  readonly items: OutlineItem[];
}

export async function readPdf(bytes: Uint8Array): Promise<ReadPdf> {
  const task = getDocument({ data: bytes.slice(), disableFontFace: true, useSystemFonts: false, verbosity: 0 });
  const pdf = await task.promise;
  try {
    const pageTexts: string[] = [];
    const links: ReadPdf["links"] = [];
    const structRoles: string[][] = [];
    const figureAlts: string[] = [];
    let pageSize = { width: 0, height: 0 };
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      if (n === 1) {
        const [, , width, height] = page.view;
        pageSize = { width: width!, height: height! };
      }
      const content = await page.getTextContent();
      let line = "";
      const lines: string[] = [];
      for (const item of content.items) {
        if (!("str" in item)) continue;
        line += item.str;
        if (item.hasEOL) {
          lines.push(line);
          line = "";
        }
      }
      if (line) lines.push(line);
      pageTexts.push(lines.join("\n"));
      for (const annotation of await page.getAnnotations()) {
        if (annotation.subtype !== "Link") continue;
        const destPage = Array.isArray(annotation.dest) ? (await pdf.getPageIndex(annotation.dest[0])) + 1 : undefined;
        links.push({ page: n, rect: annotation.rect, ...(annotation.url ? { url: annotation.url } : {}), ...(destPage ? { destPage } : {}) });
      }
      const roles: string[] = [];
      const walk = (node: { role?: string; alt?: string; children?: unknown[] }) => {
        if (node.role && node.role !== "Root") roles.push(node.role);
        if (node.role === "Figure" && node.alt) figureAlts.push(node.alt);
        for (const child of node.children ?? []) walk(child as typeof node);
      };
      const tree = await page.getStructTree();
      if (tree) walk(tree as never);
      structRoles.push(roles);
    }
    const outline = await readOutline(pdf, (await pdf.getOutline()) ?? []);
    const { info } = await pdf.getMetadata();
    const lang = await langOf(bytes);
    return { pageCount: pdf.numPages, pageTexts, text: pageTexts.join("\n"), links, outline, info: info as Record<string, unknown>, lang, pageSize, structRoles, figureAlts };
  } finally {
    await task.destroy();
  }
}

type PdfDocument = Awaited<ReturnType<typeof getDocument>["promise"]>;

async function readOutline(pdf: PdfDocument, items: readonly { title: string; dest: unknown; items: unknown[] }[]): Promise<OutlineItem[]> {
  const out: OutlineItem[] = [];
  for (const item of items) {
    const dest = Array.isArray(item.dest) ? item.dest : [];
    const page = dest[0] ? (await pdf.getPageIndex(dest[0])) + 1 : 0;
    out.push({ title: item.title, page, items: await readOutline(pdf, item.items as never) });
  }
  return out;
}

async function langOf(bytes: Uint8Array): Promise<string | null> {
  const match = /\/Lang \(([^)]*)\)/.exec(latin1(bytes));
  return match ? match[1]! : null;
}

export function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return out;
}

/** The objects of an uncompressed-dictionary PDF (ours), as source text, with stream data inflated when Flate-encoded. */
export function rawObjects(bytes: Uint8Array): { id: number; dict: string; stream?: Uint8Array }[] {
  const source = latin1(bytes);
  const objects: { id: number; dict: string; stream?: Uint8Array }[] = [];
  const pattern = /(\d+) 0 obj\n/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source))) {
    const start = match.index + match[0].length;
    const id = Number(match[1]);
    const streamAt = source.indexOf("\nstream\n", start);
    const endAt = source.indexOf("\nendobj", start);
    if (streamAt !== -1 && streamAt < endAt) {
      const dict = source.slice(start, streamAt);
      const length = Number(/\/Length (\d+)>>$/.exec(dict)![1]);
      const data = bytes.subarray(streamAt + 8, streamAt + 8 + length);
      objects.push({ id, dict, stream: dict.includes("/FlateDecode") ? new Uint8Array(inflateSync(data)) : data });
      pattern.lastIndex = streamAt + 8 + length;
    } else {
      objects.push({ id, dict: source.slice(start, endAt) });
    }
  }
  return objects;
}

/** The content stream of each page, decompressed, as text. */
export function pageContents(bytes: Uint8Array): string[] {
  const objects = rawObjects(bytes);
  return objects
    .filter((object) => object.dict.startsWith("<</Type /Page "))
    .map((page) => {
      const id = Number(/\/Contents (\d+) 0 R/.exec(page.dict)![1]);
      return latin1(objects.find((object) => object.id === id)!.stream!);
    });
}

/** The dictionaries of the image objects (soft masks included). */
export function imageObjects(bytes: Uint8Array): string[] {
  return rawObjects(bytes)
    .filter((object) => object.dict.includes("/Subtype /Image"))
    .map((object) => object.dict);
}
