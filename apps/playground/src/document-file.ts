// The document as a file, and a file as the document. main.ts loads this when one is asked for, and each converter is
// loaded with the first file that needs it. Molat Writer makes its Word and PDF files here too.
import type { Doc, Editor } from "@molat/engine";
import { missingCharactersNote } from "./pdf-note.ts";
import type { MadeFile } from "./save-file.ts";

export type FileFormat = "docx" | "pdf" | "odt" | "epub";

export async function documentFile(format: FileFormat, doc: Doc): Promise<MadeFile> {
  if (format === "pdf") {
    let note = "";
    const { exportPdf } = await import("@molat/pdf");
    const bytes = await exportPdf(doc, { loadImage: loadPixels, onCharactersMissing: (characters) => (note = missingCharactersNote(characters, "Word")) });
    return { ...file(bytes, "application/pdf"), note };
  }
  const { exportDocx, exportEpub, exportOdt } = await import("@molat/convert");
  if (format === "docx") return file(await exportDocx(doc, { loadImage: loadPixels }), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  if (format === "odt") return file(await exportOdt(doc, { loadImage: loadPixels }), "application/vnd.oasis.opendocument.text");
  return file(await exportEpub(doc, { loadImage }), "application/epub+zip");
}

const file = (bytes: Uint8Array, type: string): MadeFile => ({ file: new Blob([bytes as BlobPart], { type }), note: "" });

interface Picture {
  readonly bytes: Uint8Array;
  readonly mime: string;
}

/**
 * A picture of this site or a `data:` address. Any other is left to the exporter: the browser refuses it without asking
 * for it. Null too for a file this browser can't show as a picture.
 */
async function fetchPicture(src: string): Promise<{ readonly file: Blob; readonly image: HTMLImageElement } | null> {
  const image = new Image();
  try {
    const response = await fetch(src, { mode: "same-origin" });
    if (!response.ok) return null;
    const file = await response.blob();
    image.src = URL.createObjectURL(file);
    await image.decode();
    return { file, image };
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(image.src);
  }
}

const pictureOf = async (file: Blob): Promise<Picture> => ({ bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type.split(";")[0]! });

/** For e-books, whose readers show what a browser does. */
async function loadImage(src: string): Promise<Picture | null> {
  const picture = await fetchPicture(src);
  return picture && pictureOf(picture.file);
}

/** The widest and tallest drawing made: canvases have a limit. */
const maxSide = 4096;

/** For formats, and programs that open them, sure of PNG and JPEG only: any other picture, such as an SVG, is drawn as a PNG. */
async function loadPixels(src: string): Promise<Picture | null> {
  const picture = await fetchPicture(src);
  if (!picture) return null;
  const { file, image } = picture;
  if (/^image\/(png|jpeg)/.test(file.type)) return pictureOf(file);
  const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(image.naturalWidth * scale);
  canvas.height = Math.round(image.naturalHeight * scale);
  canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
  const drawn = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  return drawn && pictureOf(drawn);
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
