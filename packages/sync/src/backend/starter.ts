// The content a new shared document starts with.
import type { Doc } from "@molat/engine";
import * as Y from "yjs";
import { bindYDoc } from "../binding.ts";
import { readDoc } from "../read-doc.ts";

/** A caret needs a paragraph to be in. The id is fixed, so two people who open a new document at once get it once. */
export const emptyDocument: Doc = { blocks: [{ id: "start", type: "paragraph", content: [] }] };

/** Whether anything was ever written to this document. */
export function hasContent(ydoc: Y.Doc): boolean {
  return readDoc(ydoc).blocks.length > 0;
}

/**
 * Writes `starter` into an empty Y.Doc. Two people can open a new document at the same moment and both write it, so
 * the same starter is always the same Yjs update, which merges into one copy. Give its blocks fixed ids.
 */
export function writeStarter(ydoc: Y.Doc, starter: Doc): void {
  const source = new Y.Doc();
  source.clientID = clientIdOf(starter);
  const writer = bindYDoc(source, { onRemoteTransaction: () => {} });
  writer.applyOperations(starter.blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })));
  writer.destroy();
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(source));
  source.destroy();
}

/** A Yjs client id made from the starter's content, so different starters never share one by design. */
function clientIdOf(starter: Doc): number {
  const json = JSON.stringify(starter);
  let hash = 0x811c9dc5;
  for (let i = 0; i < json.length; i++) hash = Math.imul(hash ^ json.charCodeAt(i), 0x01000193) >>> 0;
  return hash;
}
