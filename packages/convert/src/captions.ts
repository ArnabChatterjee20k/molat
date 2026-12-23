// The line under an image, a video, a sound or a file, for formats that write it as a paragraph.
import { imageCaption, isMediaType, mediaAsText } from "@molat/engine";
import type { Block } from "@molat/engine";

/**
 * The blocks with the caption of each image as a paragraph after it, so it is written also when the picture can't be,
 * and with each video, sound and file, which can't be shown, as a line that names and links it.
 * The same blocks when there are none. `replaced` is called with each new block and the one it was made from: the
 * one it belongs to, for a caption. With `of: "media"` images keep their caption, for a format that writes both as one.
 * Recurses once per level: cap the nesting first.
 */
export function withCaptionParagraphs(blocks: readonly Block[], replaced: (made: Block, from: Block) => void = () => {}, of: "all" | "media" = "all"): readonly Block[] {
  let isSame = true;
  const written = blocks.flatMap((block): Block[] => {
    const isMedia = isMediaType(block.type);
    const caption = (block.type === "image" && of === "all") || isMedia ? imageCaption(block.attrs) : "";
    const shown = isMedia ? mediaAsText({ ...block, attrs: { ...block.attrs, caption: null } }) : block;
    if (shown !== block) {
      isSame = false;
      replaced(shown, block);
    }
    if (caption) {
      isSame = false;
      const paragraph: Block = { id: `${block.id}:caption`, type: "paragraph", content: [{ text: caption }] };
      replaced(paragraph, block);
      return [shown, paragraph];
    }
    const children = block.children && withCaptionParagraphs(block.children, replaced, of);
    if (!children || children === block.children) return [shown];
    isSame = false;
    const copy: Block = { ...block, children };
    replaced(copy, block);
    return [copy];
  });
  return isSame ? blocks : written;
}
