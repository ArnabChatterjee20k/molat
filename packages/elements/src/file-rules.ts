import type { Attrs, MediaType } from "@molat/engine";
import { imageFileMessages, imageFileTypes, maxImageFileBytes, type FileMessages, type ImageUploader } from "./image-upload.ts";

/** What someone may choose for a kind of block, and what they are told about it. */
export interface FileRule {
  /** What the backend is told the file is for; none for an image. */
  readonly kind?: Parameters<ImageUploader["upload"]>[1]["kind"];
  /** Types and patterns, as a file field takes them; empty takes any file. */
  readonly accept: readonly string[];
  readonly maxBytes: number;
  /** On the button that opens the file dialog. */
  readonly uploadLabel: string;
  readonly messages: FileMessages;
  /** What is left behind of the file before, when another takes its place in the block. */
  readonly outdated: Attrs;
}

/** The largest video, sound or file taken, in bytes. A backend may set a lower limit of its own. */
const maxMediaFileBytes = 100 * 1024 * 1024;

function mediaRule(kind: FileRule["kind"], noun: string, article: string, accept: readonly string[], outdated: Attrs): FileRule {
  return {
    kind,
    accept,
    maxBytes: maxMediaFileBytes,
    uploadLabel: `Upload ${article} ${noun}`,
    messages: {
      type: `Choose ${article} ${noun}.`,
      size: `That ${noun} is over 100 MB. Choose a smaller one.`,
      refused: `That kind of ${noun} can't be uploaded here. Try another one.`,
      tooLarge: `The server refused that ${noun} as too large. Choose a smaller one.`,
      failed: `Couldn't upload that ${noun}. Try again.`,
      unsafe: `The server returned an address for that ${noun} that can't be opened.`,
    },
    outdated,
  };
}

export const mediaRules: Readonly<Record<MediaType, FileRule>> = {
  video_player: mediaRule("video", "video", "a", ["video/*"], { name: null }),
  audio_player: mediaRule("audio", "audio file", "an", ["audio/*"], { name: null }),
  file_download: mediaRule("file", "file", "a", [], { name: null, size: null }),
};

/** The blocks that show a file someone links or uploads, by type. */
export const fileRules: ReadonlyMap<string, FileRule> = new Map([
  ["image", { accept: imageFileTypes, maxBytes: maxImageFileBytes, uploadLabel: "Upload an image", messages: imageFileMessages, outdated: { height: null } }],
  ...Object.entries(mediaRules),
]);
