import { canonicalJson, hashString } from "./json.ts";
import type { Block, Doc } from "./model.ts";

/**
 * A content hash of one block, for `Transaction.expectedBlocks`.
 * Text and atom blocks: type, attrs, extra, suggestion and content. Containers: type, attrs, extra, suggestion and the ordered ids
 * of their children (not the children's content, so editing inside a list does not change the list's hash).
 */
export function blockHash(block: Block): string {
  const children = block.children?.map((child) => child.id);
  return hashString(canonicalJson({ type: block.type, attrs: block.attrs ?? {}, content: block.content, children, ...(block.extra !== undefined ? { extra: block.extra } : {}), ...(block.suggestion !== undefined ? { suggestion: block.suggestion } : {}) }));
}

/** The hash `expectedBlocks[ROOT_KEY]` is checked against: the ordered ids of the top-level blocks. */
export function topLevelHash(doc: Doc): string {
  return hashString(canonicalJson(doc.blocks.map((block) => block.id)));
}
