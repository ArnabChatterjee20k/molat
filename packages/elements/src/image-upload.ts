import { isMediaType, isSafeMediaSrc, isSafeSrc, type Attrs, type BlockId, type EditorController } from "@molat/engine";
import { findBlock } from "./doc-reading.ts";
import type { FileRule } from "./file-rules.ts";
import { isReadOnly } from "./read-only.ts";

/**
 * Where the editor puts an image, a video, a sound or another file someone chose or pasted. The same shape as `AssetStore` in
 * `@molat/backend`, so a backend's `assets` can be passed as is.
 */
export interface ImageUploader {
  /** `kind` says what the file is for, and is left out for an image. */
  upload(file: Blob, context: { readonly documentId: string; readonly name: string; readonly kind?: "image" | "video" | "audio" | "file" }): Promise<{ readonly url: string }>;
  /**
   * Optional. Deletes a file that was uploaded but never put in the document, because the person cancelled.
   * Without it, a cancelled upload stays in the store.
   */
  remove?(url: string, context: { readonly documentId: string }): Promise<void>;
}

/** Asks the store to delete an upload that no document refers to. A store that can't, or a failure, leaves it there. */
export function forgetUpload(assets: ImageUploader, url: string, documentId: string): void {
  if (!assets.remove) return;
  void Promise.resolve()
    .then(() => assets.remove!(url, { documentId }))
    .catch(() => {});
}

/** The image types a file can have: the raster types `isSafeImageUrl` also allows as data URLs. */
export const imageFileTypes: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];

/** The largest image file taken, in bytes. A backend may set a lower limit of its own. */
export const maxImageFileBytes = 10 * 1024 * 1024;

/** How long reading an image's size may take, in milliseconds. */
const sizeReadTimeoutMs = 10_000;

/** What someone is told when a file can't be taken. */
export interface FileMessages {
  readonly type: string;
  readonly size: string;
  /** The server takes no file of that kind. */
  readonly refused?: string;
  readonly tooLarge: string;
  readonly failed: string;
  readonly unsafe: string;
}

export const imageFileMessages = {
  type: "Choose a PNG, JPEG, GIF, WebP or AVIF image.",
  size: "That image is over 10 MB. Choose a smaller one.",
  unreadable: "That file isn't an image that can be shown.",
  tooLarge: "The server refused that image as too large. Choose a smaller one.",
  failed: "Couldn't upload that image. Try again.",
  unsafe: "The server returned an image address that can't be shown.",
};

/** The attrs of the image block an uploaded file becomes: its address and its size, so its space is reserved. */
export interface UploadedImage {
  readonly src: string;
  readonly width: number;
  readonly height: number;
}

type Upload = { readonly ok: true; readonly url: string } | { readonly ok: false; readonly message: string };

export type ImageUploadResult = { readonly ok: true; readonly image: UploadedImage } | { readonly ok: false; readonly message: string };

export interface PictureSize {
  readonly width: number;
  readonly height: number;
}

/** A picture's size when it is shown at most `width` wide, in its own shape. */
export function fitWidth(size: PictureSize, width = size.width): PictureSize {
  if (width >= size.width) return { width: size.width, height: size.height };
  return { width, height: Math.max(1, Math.round((width * size.height) / size.width)) };
}

/** The message for a file that can't be taken, or null when it can. Checks the type and size the page reports. */
export function imageFileProblem(file: Blob): string | null {
  if (!imageFileTypes.includes(file.type.toLowerCase())) return imageFileMessages.type;
  if (file.size > maxImageFileBytes) return imageFileMessages.size;
  return null;
}

/** The pixel size of an image file, or null when it can't be decoded as an image. */
export async function readImageSize(file: Blob): Promise<{ readonly width: number; readonly height: number } | null> {
  const size = await decodedSize(file);
  return size && isPositiveSize(size.width) && isPositiveSize(size.height) ? size : null;
}

function isPositiveSize(value: number): boolean {
  return Number.isInteger(value) && value > 0;
}

async function decodedSize(file: Blob): Promise<{ width: number; height: number } | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      const size = { width: bitmap.width, height: bitmap.height };
      bitmap.close?.();
      return size;
    } catch {
      return null;
    }
  }
  if (typeof Image === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return null;
  const url = URL.createObjectURL(file);
  try {
    return await new Promise((resolve) => {
      const image = new Image();
      const timer = setTimeout(() => resolve(null), sizeReadTimeoutMs);
      image.onload = () => {
        clearTimeout(timer);
        resolve({ width: image.naturalWidth, height: image.naturalHeight });
      };
      image.onerror = () => {
        clearTimeout(timer);
        resolve(null);
      };
      image.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Checks an image file, reads its size, uploads it and checks the address that comes back.
 * Never throws: a problem comes back as a message for the person choosing the file.
 */
export async function uploadImage(uploader: ImageUploader, documentId: string, file: File): Promise<ImageUploadResult> {
  const problem = imageFileProblem(file);
  if (problem) return { ok: false, message: problem };
  const size = await readImageSize(file);
  if (!size) return { ok: false, message: imageFileMessages.unreadable };
  const uploaded = await send(uploader, { documentId, name: file.name }, file, imageFileMessages, isSafeSrc);
  return uploaded.ok ? { ok: true, image: { src: uploaded.url, width: size.width, height: size.height } } : uploaded;
}

/** Whether a file is one of the types a field takes: `type/*` patterns, exact types, or any when none is named. */
function isAccepted(accept: readonly string[], { type }: Blob): boolean {
  return accept.length === 0 || accept.some((pattern) => (pattern.endsWith("/*") ? type.toLowerCase().startsWith(pattern.slice(0, -1)) : type.toLowerCase() === pattern));
}

/** Checks and uploads the file for a block of `type`, and gives the attrs of that block. Never throws, as `uploadImage`. */
export async function uploadFile(uploader: ImageUploader, documentId: string, file: File, type: string, rule: FileRule): Promise<{ readonly ok: true; readonly attrs: Attrs & { readonly src: string } } | { readonly ok: false; readonly message: string }> {
  if (!isMediaType(type)) {
    const result = await uploadImage(uploader, documentId, file);
    return result.ok ? { ok: true, attrs: { ...result.image } } : result;
  }
  if (!isAccepted(rule.accept, file)) return { ok: false, message: rule.messages.type };
  if (file.size > rule.maxBytes) return { ok: false, message: rule.messages.size };
  const uploaded = await send(uploader, { documentId, name: file.name, kind: rule.kind }, file, rule.messages, isSafeMediaSrc);
  if (!uploaded.ok) return uploaded;
  return { ok: true, attrs: { src: uploaded.url, ...(file.name ? { name: file.name } : {}), ...(type === "file_download" ? { size: file.size } : {}) } };
}

async function send(uploader: ImageUploader, context: Parameters<ImageUploader["upload"]>[1], file: File, messages: FileMessages, isSafe: (url: string) => boolean): Promise<Upload> {
  let url: string;
  try {
    url = (await uploader.upload(file, context)).url;
  } catch (error) {
    // A BackendError from `@molat/backend`, read by its shape so this package needs no import of it.
    const kind = typeof error === "object" && error !== null ? (error as { kind?: unknown }).kind : undefined;
    return { ok: false, message: (kind === "too-large" ? messages.tooLarge : kind === "invalid" ? messages.refused : undefined) ?? messages.failed };
  }
  // The editor loads only what it can show safely, and never inlines the bytes as a data: URL.
  if (typeof url !== "string" || !/^(https?:\/\/|\/(?!\/))/i.test(url) || !isSafe(url)) return { ok: false, message: messages.unsafe };
  return { ok: true, url };
}

/**
 * The pixel size of the image at an address someone typed, read by loading it off the page without
 * credentials or a referrer. Null when the address isn't one the editor shows safely, the image doesn't
 * load, or it takes longer than ten seconds. Never throws.
 */
export function readLinkedImageSize(src: string): Promise<{ readonly width: number; readonly height: number } | null> {
  if (typeof Image === "undefined" || typeof src !== "string" || src === "" || !isSafeSrc(src)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const image = new Image();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (size: { width: number; height: number } | null) => {
      clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      resolve(size);
    };
    timer = setTimeout(() => {
      finish(null);
      // Stops the download.
      image.src = "";
    }, sizeReadTimeoutMs);
    image.onload = () => finish(isPositiveSize(image.naturalWidth) && isPositiveSize(image.naturalHeight) ? { width: image.naturalWidth, height: image.naturalHeight } : null);
    image.onerror = () => finish(null);
    image.crossOrigin = "anonymous";
    image.referrerPolicy = "no-referrer";
    image.src = src;
  });
}

/**
 * Gives the image block `blockId` the size of the picture its `src` names, once that is known. The page
 * doesn't wait for it. The change stays out of undo history, so one undo still takes back the whole
 * insert. Does nothing when the size can't be read, the block is gone, its `src` changed meanwhile, or it
 * already has a size. With `width`, the picture is shown at most that wide.
 */
export async function sizeLinkedImage(controller: EditorController, blockId: BlockId, width?: number): Promise<void> {
  const src = findBlock(controller.doc, blockId)?.attrs?.src;
  if (typeof src !== "string") return;
  const size = await readLinkedImageSize(src);
  if (!size || isReadOnly(controller)) return;
  const block = findBlock(controller.doc, blockId);
  const attrs = block?.attrs;
  if (!block || block.type !== "image" || !attrs || attrs.src !== src || attrs.width !== width || attrs.height !== undefined) return;
  controller.apply({ ops: [{ type: "set_block", blockId, attrs: { ...attrs, ...fitWidth(size, width) } }], actor: controller.actor, selectionBefore: controller.selection, addToHistory: false });
}
