// Who else is in the document and where their selection is, over y-protocols awareness.
import * as Y from "yjs";
import type { Awareness } from "y-protocols/awareness";
import type { Actor, BlockId, Point, Selection } from "@molat/engine";
import { blocksOf, contentOf, readOrder, readParent } from "./layout.ts";
import { placementOf } from "./placement.ts";

/** One other participant, with their selection resolved against this replica's document. */
export interface Peer {
  readonly clientId: number;
  readonly actor: Actor;
  readonly isAgent: boolean;
  readonly color: string;
  /** Null when they have no selection, or it pointed into a block that no longer exists. */
  readonly selection: Selection | null;
}

export interface Presence {
  /** Shares this participant's selection. Text points are tied to the text, so they move with edits. */
  setSelection(selection: Selection | null): void;
  /** Everyone else currently present. */
  peers(): Peer[];
  /** Called when anyone's presence changes. Returns an unsubscribe function. */
  onChange(listener: () => void): () => void;
  /** Clears this participant's presence and stops listening. */
  destroy(): void;
}

export interface PresenceOptions {
  readonly actor: Actor;
  /** CSS colour for this participant's cursor. Defaults to one picked from the actor id. */
  readonly color?: string;
}

/** Awareness field holding Molat presence. */
const presenceField = "molat";

/** A point as shared: the block, a Yjs relative position in its text, and the offset it was sent at. */
interface SharedPoint {
  readonly blockId: BlockId;
  readonly offset: number;
  readonly position: unknown;
}

type SharedSelection =
  | { readonly kind: "text"; readonly anchor: SharedPoint; readonly head: SharedPoint }
  | { readonly kind: "blocks"; readonly blockIds: readonly BlockId[] };

interface SharedPresence {
  readonly actor: Actor;
  readonly color: string;
  readonly selection: SharedSelection | null;
}

const palette = ["#d9480f", "#2b8a3e", "#1971c2", "#9c36b5", "#c2255c", "#0c8599", "#e67700", "#5f3dc4"];

export function colorFor(actorId: string): string {
  let hash = 0;
  for (let i = 0; i < actorId.length; i++) hash = (hash * 31 + actorId.charCodeAt(i)) >>> 0;
  return palette[hash % palette.length]!;
}

export function createPresence(awareness: Awareness, options: PresenceOptions): Presence {
  const ydoc = awareness.doc;
  const color = options.color ?? colorFor(options.actor.id);
  const publish = (selection: SharedSelection | null): void => {
    const state: SharedPresence = { actor: options.actor, color, selection };
    awareness.setLocalStateField(presenceField, state);
  };
  publish(null);

  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  awareness.on("change", notify);

  return {
    setSelection(selection) {
      publish(selection === null ? null : share(ydoc, selection));
    },
    peers() {
      const peers: Peer[] = [];
      for (const [clientId, state] of awareness.getStates()) {
        if (clientId === awareness.clientID) continue;
        const shared = (state as Record<string, unknown>)[presenceField] as SharedPresence | null | undefined;
        if (shared === null || shared === undefined || typeof shared.actor?.id !== "string") continue;
        peers.push({
          clientId,
          actor: shared.actor,
          isAgent: shared.actor.kind === "agent",
          color: typeof shared.color === "string" ? shared.color : colorFor(shared.actor.id),
          selection: shared.selection === null ? null : resolve(ydoc, shared.selection),
        });
      }
      return peers;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy() {
      awareness.off("change", notify);
      listeners.clear();
      awareness.setLocalStateField(presenceField, null);
    },
  };
}

function share(ydoc: Y.Doc, selection: Selection): SharedSelection {
  if (selection.kind === "blocks") return { kind: "blocks", blockIds: [...selection.blockIds] };
  return { kind: "text", anchor: sharePoint(ydoc, selection.anchor), head: sharePoint(ydoc, selection.head) };
}

function sharePoint(ydoc: Y.Doc, point: Point): SharedPoint {
  const entry = blocksOf(ydoc).get(point.blockId);
  const text = entry === undefined ? undefined : contentOf(entry);
  const position = text === undefined ? null : Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, point.offset));
  return { blockId: point.blockId, offset: point.offset, position };
}

/** Whether the editor shows this block: stored, and not under a deleted ancestor. */
function isShown(ydoc: Y.Doc, id: BlockId): boolean {
  const blocks = blocksOf(ydoc);
  return placementOf(id, (other) => {
    const entry = blocks.get(other);
    return entry === undefined ? undefined : { parent: readParent(entry), order: readOrder(entry) };
  }).isShown;
}

function resolve(ydoc: Y.Doc, selection: SharedSelection): Selection | null {
  if (selection.kind === "blocks") {
    const blockIds = selection.blockIds.filter((id) => isShown(ydoc, id));
    return blockIds.length > 0 ? { kind: "blocks", blockIds } : null;
  }
  const anchor = resolvePoint(ydoc, selection.anchor);
  const head = resolvePoint(ydoc, selection.head);
  return anchor === null || head === null ? null : { kind: "text", anchor, head };
}

function resolvePoint(ydoc: Y.Doc, point: SharedPoint): Point | null {
  const entry = blocksOf(ydoc).get(point.blockId);
  if (entry === undefined || !isShown(ydoc, point.blockId)) return null;
  const text = contentOf(entry);
  if (text === undefined || point.position === null) return { blockId: point.blockId, offset: point.offset };
  const absolute = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(point.position), ydoc);
  // Before this replica has received the text the position refers to, fall back to the sent offset.
  if (absolute === null || absolute.type !== text) return { blockId: point.blockId, offset: Math.min(point.offset, text.length) };
  return { blockId: point.blockId, offset: absolute.index };
}
