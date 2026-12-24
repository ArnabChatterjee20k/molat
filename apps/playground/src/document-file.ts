// The document as a file, and a file as the document. main.ts loads this when one is asked for, and each converter is
// loaded with the first file that needs it.
import type { Doc, Editor } from "@molat/engine";

export type FileFormat = "docx" | "pdf" | "odt" | "epub";

export async function documentFile(format: FileFormat, doc: Doc): Promise<Blob> {
  if (format === "pdf") return file(await (await import("@molat/pdf")).exportPdf(doc, { loadImage: loadPixels }), "application/pdf");
  const { exportDocx, exportEpub, exportOdt } = await import("@molat/convert");
  if (format === "docx") return file(await exportDocx(doc, { loadImage: loadPixels }), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  if (format === "odt") return file(await exportOdt(doc, { loadImage }), "application/vnd.oasis.opendocument.text");
  return file(await exportEpub(doc, { loadImage }), "application/epub+zip");
}

const file = (bytes: Uint8Array, type: string) => new Blob([bytes as BlobPart], { type });

interface Picture {
  readonly bytes: Uint8Array;
  readonly mime: string;
}

/** A picture of this site or a `data:` address. Any other is left to the exporter: the browser refuses it without asking for it. */
async function fetchPicture(src: string): Promise<Blob | null> {
  try {
    const response = await fetch(src, { mode: "same-origin" });
    return response.ok ? await response.blob() : null;
  } catch {
    return null;
  }
}

const pictureOf = async (blob: Blob): Promise<Picture> => ({ bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type.split(";")[0]! });

async function loadImage(src: string): Promise<Picture | null> {
  const blob = await fetchPicture(src);
  return blob && pictureOf(blob);
}

/** The widest and tallest drawing made: canvases have a limit. */
const maxSide = 4096;

/** The picture for a format that takes only PNG and JPEG: any other, such as an SVG, is drawn as a PNG. */
async function loadPixels(src: string): Promise<Picture | null> {
  const blob = await fetchPicture(src);
  if (!blob || /^image\/(png|jpeg)/.test(blob.type)) return blob && pictureOf(blob);
  const image = new Image();
  image.src = URL.createObjectURL(blob);
  try {
    await image.decode();
    const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(image.naturalWidth * scale);
    canvas.height = Math.round(image.naturalHeight * scale);
    canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
    const drawn = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
    return drawn && (await pictureOf(drawn));
  } catch {
    // Not a picture this browser can show.
    return null;
  } finally {
    URL.revokeObjectURL(image.src);
  }
}

/** Puts the file's document in place of the editor's, as one edit, if it can still be written to. Gives what to tell about it. */
export async function openOdt(file: File, editor: Editor, canWrite: () => boolean): Promise<string> {
  try {
    const { importOdt } = await import("@molat/convert");
    const { blocks } = await importOdt(await file.arrayBuffer());
    if (!canWrite()) return "";
    const result = editor.apply({
      ops: [...editor.doc.blocks.map((block) => ({ type: "remove_block" as const, blockId: block.id })), ...blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block }))],
      actor: editor.actor,
    });
    return result.ok ? `Opened ${file.name}` : `${result.error.message} ${result.error.fix}`;
  } catch (error) {
    if (error instanceof Error && "fix" in error) return `${error.message} ${error.fix}`;
    throw error;
  }
}
