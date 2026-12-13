// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from "vitest";
import { imageFileMessages, imageFileProblem, maxImageFileBytes, uploadImage, type ImageUploader } from "../src/image-upload.ts";

afterEach(() => vi.unstubAllGlobals());

const png = (name = "cat.png") => new File([new Uint8Array(8)], name, { type: "image/png" });

function bitmapOf(width: number, height: number) {
  vi.stubGlobal("createImageBitmap", async () => ({ width, height, close() {} }));
}

describe("imageFileProblem", () => {
  test.each(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"])("takes %s", (type) => {
    expect(imageFileProblem(new File([new Uint8Array(1)], "a", { type }))).toBeNull();
  });

  test.each(["image/svg+xml", "text/html", "application/pdf", ""])("refuses the type %j", (type) => {
    expect(imageFileProblem(new File([new Uint8Array(1)], "a", { type }))).toBe(imageFileMessages.type);
  });

  test("refuses a file over the size cap", () => {
    const big = { type: "image/png", size: maxImageFileBytes + 1 } as Blob;
    expect(imageFileProblem(big)).toBe(imageFileMessages.size);
  });
});

describe("uploadImage", () => {
  test("uploads the file with its name and returns its address and pixel size", async () => {
    bitmapOf(640, 480);
    const upload = vi.fn(async () => ({ url: "https://cdn.example.com/cat.png" }));
    const result = await uploadImage({ upload }, "doc-1", png());
    expect(result).toEqual({ ok: true, image: { src: "https://cdn.example.com/cat.png", width: 640, height: 480 } });
    expect(upload).toHaveBeenCalledWith(expect.any(File), { documentId: "doc-1", name: "cat.png" });
  });

  test("does not upload a file that can't be decoded", async () => {
    vi.stubGlobal("createImageBitmap", async () => {
      throw new Error("bad image");
    });
    const upload = vi.fn();
    expect(await uploadImage({ upload }, "d", png())).toEqual({ ok: false, message: imageFileMessages.unreadable });
    expect(upload).not.toHaveBeenCalled();
  });

  test.each(["javascript:alert(1)", "data:image/png;base64,AAAA", "//other.example/a.png", "blob:https://example.com/x", ""])("refuses the returned address %j", async (url) => {
    bitmapOf(10, 10);
    const result = await uploadImage({ upload: async () => ({ url }) }, "d", png());
    expect(result).toEqual({ ok: false, message: imageFileMessages.unsafe });
  });

  test("says when the server found the file too large, and otherwise that the upload failed", async () => {
    bitmapOf(10, 10);
    const refuse = (error: unknown): ImageUploader => ({
      upload: async () => {
        throw error;
      },
    });
    expect(await uploadImage(refuse({ name: "BackendError", kind: "too-large" }), "d", png())).toEqual({ ok: false, message: imageFileMessages.tooLarge });
    expect(await uploadImage(refuse(new Error("boom")), "d", png())).toEqual({ ok: false, message: imageFileMessages.failed });
  });
});
