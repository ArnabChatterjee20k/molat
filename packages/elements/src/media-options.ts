import { mediaName, mediaTypes, type MediaType } from "@molat/engine";
import type { BlockOptions } from "./block-menu.ts";
import { captionEdit, editCaptionAt, loadImageTools, replaceEdit } from "./image-options.ts";

const own: Readonly<Record<MediaType, Pick<BlockOptions, "edits" | "drawnIn">>> = {
  video_player: { edits: [{ value: "play", label: () => "Play or pause" }], drawnIn: "video" },
  audio_player: { edits: [{ value: "play", label: () => "Play or pause" }] },
  file_download: { edits: [{ value: "download", label: () => "Download" }, { value: "name", label: () => "Rename", field: { label: "File name", text: mediaName } }], drawnIn: ".molat-file" },
};

/** The options of a video, a sound and a file to download. */
export const mediaOptions: readonly (readonly [string, BlockOptions])[] = (Object.keys(own) as MediaType[]).map((type) => [
  type,
  {
    label: `${mediaTypes[type]} options`,
    ...own[type],
    edits: [...own[type].edits!, captionEdit, replaceEdit],
    editAt: editCaptionAt,
    loadTools: loadImageTools,
    // The menu shows only while the block is the one selected.
    remove: { label: `Remove ${mediaTypes[type].toLowerCase()}`, action: () => ({ command: "deleteSelection", args: {} }) },
  },
]);
