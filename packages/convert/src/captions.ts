// The line under an image, for formats that write it as a paragraph.
import { imageCaption } from "@molat/engine";
import type { Block } from "@molat/engine";

/**
 * The blocks with the caption of each image as a paragraph after it, so it is written also when the picture can't be.
 * The same blocks when no image has one. `replaced` is called with each new block and the one it was made from: the
 * image, for a caption. Recurses once per level: cap the nesting first.
 */
export function withCaptionParagraphs(blocks: readonly Block[], replaced: (made: Block, from: Block) => void = () => {}): readonly Block[] {
  let isSame = true;
  const written = blocks.flatMap((block): Block[] => {
    const caption = block.type === "image" ? imageCaption(block.attrs) : "";
    if (caption) {
      isSame = false;
      const paragraph: Block = { id: `${block.id}:caption`, type: "paragraph", content: [{ text: caption }] };
      replaced(paragraph, block);
      return [block, paragraph];
    }
    const children = block.children && withCaptionParagraphs(block.children, replaced);
    if (!children || children === block.children) return [block];
    isSame = false;
    const copy: Block = { ...block, children };
    replaced(copy, block);
    return [copy];
  });
  return isSame ? blocks : written;
}
