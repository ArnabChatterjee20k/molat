// The whole-block edits the page's buttons make: ordinary operations and commands, which suggestion mode turns into suggestions.
import { findPlace, isFormerPlace } from "@molat/engine";
import type { BlockId, Editor, Result } from "@molat/engine";

export type BlockEditName = "up" | "down" | "quote" | "list" | "remove";

/** The top-level block the selection starts in. */
export function selectedBlock({ doc, selection }: Editor): BlockId | null {
  let id = selection.kind === "text" ? selection.head.blockId : selection.blockIds[0];
  while (id !== undefined) {
    const place = findPlace(doc, id);
    if (!place) return null;
    if (place.parentId === null) return id;
    id = place.parentId;
  }
  return null;
}

/** Where a block goes when it moves one place: past the next block people can see, so not past the mark a suggested move leaves behind. */
function placeAfterMove({ doc }: Editor, id: BlockId, step: -1 | 1): number | null {
  const from = doc.blocks.findIndex((block) => block.id === id);
  for (let at = from + step; at >= 0 && at < doc.blocks.length; at += step) if (!isFormerPlace(doc.blocks[at]!)) return at;
  return null;
}

/** Makes the edit on the selected block, as the editor's own author. */
export function editBlock(editor: Editor, name: BlockEditName): Result<unknown> | null {
  const id = selectedBlock(editor);
  if (id === null) return null;
  switch (name) {
    case "quote":
      return editor.command("toggleContainer", { type: "blockquote" });
    case "list":
      return editor.command("toggleList", { type: "ordered_list" });
    case "remove":
      return editor.apply({ ops: [{ type: "remove_block", blockId: id }], actor: editor.actor });
    default: {
      const index = placeAfterMove(editor, id, name === "up" ? -1 : 1);
      return index === null ? null : editor.apply({ ops: [{ type: "move_block", blockId: id, parentId: null, index }], actor: editor.actor });
    }
  }
}
