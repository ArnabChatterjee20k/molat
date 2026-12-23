// Custom blocks in the view: each one is its app's own custom element. The element gets the
// block's attrs as its `attrs` property, and asks for changes with an ATTRS_CHANGE_EVENT, which
// becomes a transaction (so it is undoable and reaches collaborators like any other edit).

import { ATTRS_CHANGE_EVENT, contentLength, createBlockId, findBlock, findPlace, textFormOf } from "@molat/engine";
import type { Actor, Attrs, Block, BlockDefinition, EditorController, Inline, Operation } from "@molat/engine";
import type { BlockRenderer } from "./render.ts";

/** Longest attrs change an element may send, as JSON text. */
const MAX_CHANGE_LENGTH = 256 * 1024;
/** Longest pasted line that is offered to custom blocks. */
const MAX_PASTED_LINE = 2048;

/** What a custom block's element receives: the attrs its block declares, and its id. */
export interface CustomBlockElement extends HTMLElement {
  attrs: Attrs;
  blockId: string;
}

/** A deep copy of attrs, frozen: the element can't change the document (or its undo history) by mutating them. */
function frozenCopy(attrs: Attrs): Attrs {
  const copy = JSON.parse(JSON.stringify(attrs)) as Attrs;
  const stack: object[] = [copy];
  while (stack.length > 0) {
    const item = Object.freeze(stack.pop()!);
    for (const value of Object.values(item)) if (typeof value === "object" && value !== null) stack.push(value);
  }
  return copy;
}

/** The attrs the block's definition declares. Others in a stored block (from a newer client, a peer, an agent) are not for its element. */
function declaredAttrs(definition: BlockDefinition, attrs: Attrs | undefined): Attrs {
  const declared = definition.spec.attrs;
  if (!attrs || !declared) return {};
  return Object.fromEntries(Object.entries(attrs).filter(([name]) => Object.hasOwn(declared, name))) as Attrs;
}

/** Reports an error app code threw, as an uncaught one would be, without stopping what the view is doing. */
export function reportThrown(error: unknown): void {
  if (typeof globalThis.reportError === "function") globalThis.reportError(error);
  else console.error(error);
}

function show(element: HTMLElement, block: Block, definition: BlockDefinition): void {
  const target = element as CustomBlockElement;
  try {
    target.blockId = block.id;
    target.attrs = frozenCopy(declaredAttrs(definition, block.attrs));
  } catch (error) {
    // The element is app code: a failing setter is reported, and the rest of the document still renders.
    reportThrown(error);
  }
}

/** Renderers for the custom blocks that name an element. */
export function customBlockRenderers(blocks: readonly BlockDefinition[]): Record<string, BlockRenderer> {
  const renderers: Record<string, BlockRenderer> = {};
  for (const definition of blocks) {
    const tag = definition.element;
    if (tag === undefined) continue;
    renderers[definition.type] = (block, document) => {
      const element = document.createElement(tag);
      show(element, block, definition);
      return {
        dom: element,
        update: (next) => {
          show(element, next, definition);
          return true;
        },
      };
    };
  }
  return renderers;
}

/**
 * The changes an event asks for: each key with its new JSON value, or `undefined` to remove it.
 * Null when the event carries none, too much, or a value that isn't JSON (a function, a node, a cycle).
 */
function requestedChanges(event: Event): Map<string, unknown> | null {
  const raw = (event as CustomEvent<{ attrs?: unknown } | null>).detail?.attrs;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  let json: string | undefined;
  try {
    json = JSON.stringify(raw);
  } catch {
    return null;
  }
  if (json === undefined || json.length > MAX_CHANGE_LENGTH) return null;
  // Values come from the JSON copy only: a getter on the element's object isn't read a second time.
  const parsed = JSON.parse(json) as Record<string, unknown>;
  const changes = new Map<string, unknown>();
  for (const key of Object.keys(raw)) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, key)!;
    if (Object.hasOwn(parsed, key)) changes.set(key, parsed[key]);
    else if ("value" in descriptor && descriptor.value === undefined) changes.set(key, undefined);
    else return null;
  }
  return changes;
}

/**
 * Applies an ATTRS_CHANGE_EVENT from a custom block's element as a `set_block`. A key set to
 * `undefined` is removed (so the attr's default applies). Returns whether it was applied; the
 * engine refuses attrs the block's spec doesn't allow.
 */
export function applyAttrsChange(controller: EditorController, actor: Actor, element: Element, customTypes: ReadonlySet<string>, event: Event): boolean {
  if (event.type !== ATTRS_CHANGE_EVENT) return false;
  const id = element.getAttribute("data-block-id");
  const block = id === null ? undefined : findBlock(controller.doc, id);
  if (!block || !customTypes.has(block.type)) return false;
  const changes = requestedChanges(event);
  if (changes === null || changes.size === 0) return false;
  // Keyed by a Map, then built with fromEntries: a "__proto__" key stays an own attr name (which
  // the engine refuses), and the attrs stay a plain object like any loaded ones.
  const next = new Map<string, unknown>(Object.entries(block.attrs ?? {}));
  for (const [key, value] of changes) {
    if (value === undefined) next.delete(key);
    else next.set(key, value);
  }
  const op: Operation = { type: "set_block", blockId: block.id, attrs: Object.fromEntries(next) as Attrs };
  return controller.apply({ ops: [op], actor }).ok;
}

function sameInlines(a: readonly Inline[], b: readonly Inline[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Pastes a single line that a custom block recognizes (its `fromMarkdown`), e.g. a bare URL for
 * an embed. Two undo steps: first the line goes in as the block's text form (`toInlines`, e.g. a
 * link); then, if the caret was in an empty text block, the block replaces that text. Undo turns
 * the block back into the text. Returns false when no custom block takes the line.
 */
export function pasteCustomBlock(controller: EditorController, actor: Actor, blocks: readonly BlockDefinition[], text: string): boolean {
  const line = text.trim();
  if (line === "" || line.length > MAX_PASTED_LINE || /[\r\n]/.test(line)) return false;
  const selection = controller.selection;
  if (selection.kind !== "text" || selection.anchor.blockId !== selection.head.blockId || selection.anchor.offset !== selection.head.offset) return false;
  const { blockId, offset } = selection.head;
  const target = findBlock(controller.doc, blockId);
  if (!target?.content) return false;
  // Only a line pasted on an empty line becomes a block; elsewhere it pastes as it was copied.
  if (contentLength(target.content) !== 0) return false;

  for (const definition of blocks) {
    if (!definition.fromMarkdown) continue;
    let attrs: Attrs | null;
    try {
      attrs = definition.fromMarkdown(line);
    } catch {
      continue;
    }
    if (attrs === null || typeof attrs !== "object") continue;
    const inlines = textFormOf(definition, { id: blockId, type: definition.type, attrs });
    if (inlines === null) continue;
    const length = contentLength(inlines);
    const asText = controller.apply({
      ops: [{ type: "insert_inline", blockId, offset, inlines }],
      actor,
      selectionAfter: { kind: "text", anchor: { blockId, offset: offset + length }, head: { blockId, offset: offset + length } },
    });
    if (!asText.ok) continue;
    const filled = findBlock(controller.doc, blockId);
    const place = findPlace(controller.doc, blockId);
    if (!filled?.content || !place || !sameInlines(filled.content, inlines)) return true;
    // Put the block before the (now empty again) text block. If the engine refuses it there, the text form stays.
    const doc = controller.doc;
    const id = createBlockId((candidate) => findBlock(doc, candidate) !== undefined);
    controller.apply({
      ops: [
        { type: "remove_inline", blockId, offset: 0, length },
        { type: "insert_block", parentId: place.parentId, index: place.index, block: { id, type: definition.type, attrs } },
      ],
      actor,
      selectionAfter: { kind: "text", anchor: { blockId, offset: 0 }, head: { blockId, offset: 0 } },
    });
    return true;
  }
  return false;
}
