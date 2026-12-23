// Who else is in the document and where their selection is, over y-protocols awareness.
import type { Awareness } from "y-protocols/awareness";
import type { Actor, BlockId, Selection } from "@molat/engine";
import type { YDocBinding } from "./binding.ts";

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
  /**
   * The actor present under a Yjs client id, for `bindEditor`'s `actorOf`. It is what that participant says about itself,
   * unless the server sets it from its own check, as molat-server does.
   */
  actorOf(clientId: number): Actor | undefined;
  /** Called when anyone's presence changes. Returns an unsubscribe function. */
  onChange(listener: () => void): () => void;
  /** Clears this participant's presence and stops listening. */
  destroy(): void;
}

export interface PresenceOptions {
  readonly actor: Actor;
  /** The binding of the awareness's Y.Doc: it ties points to the text and says which blocks the editor shows. */
  readonly binding: YDocBinding;
  /** CSS colour for this participant's cursor. Defaults to one picked from the actor id. */
  readonly color?: string;
}

/** Awareness field holding Molat presence. */
const presenceField = "molat";

/** A selection as shared. Text points are anchors from `YDocBinding.anchorPoint`. */
export type SharedSelection =
  | { readonly kind: "text"; readonly anchor: unknown; readonly head: unknown }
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
  const { binding } = options;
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
      publish(selection === null ? null : shareSelection(binding, selection));
    },
    peers() {
      const peers: Peer[] = [];
      for (const [clientId, state] of awareness.getStates()) {
        if (clientId === awareness.clientID) continue;
        const shared = (state as Record<string, unknown>)[presenceField] as SharedPresence | null | undefined;
        const actor = readActor(shared?.actor);
        if (shared === null || typeof shared !== "object" || actor === undefined) continue;
        peers.push({
          clientId,
          actor,
          isAgent: actor.kind === "agent",
          color: isPlainColor(shared.color) ? shared.color : colorFor(actor.id),
          selection: resolveSelection(binding, shared.selection),
        });
      }
      return peers;
    },
    actorOf(clientId) {
      const shared = awareness.getStates().get(clientId)?.[presenceField] as SharedPresence | null | undefined;
      return readActor(shared?.actor);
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

export function shareSelection(binding: YDocBinding, selection: Selection): SharedSelection {
  if (selection.kind === "blocks") return { kind: "blocks", blockIds: [...selection.blockIds] };
  return { kind: "text", anchor: binding.anchorPoint(selection.anchor), head: binding.anchorPoint(selection.head) };
}

/** Where a shared selection is now. Peers send them, so anything can be in one; null when it says nothing here. */
export function resolveSelection(binding: YDocBinding, value: unknown): Selection | null {
  if (typeof value !== "object" || value === null) return null;
  const selection = value as SharedSelection;
  if (selection.kind === "blocks") {
    const blockIds = Array.isArray(selection.blockIds) ? selection.blockIds.filter((id: BlockId) => typeof id === "string" && binding.isShown(id)) : [];
    return blockIds.length > 0 ? { kind: "blocks", blockIds } : null;
  }
  const anchor = binding.resolveAnchor(selection.anchor);
  const head = binding.resolveAnchor(selection.head);
  return anchor === null || head === null ? null : { kind: "text", anchor, head };
}

/** Longest string kept from a peer's presence: ids, model names and colours are short. */
const maxPresenceString = 256;

const isShortString = (value: unknown): value is string => typeof value === "string" && value.length <= maxPresenceString;

/** The actor a peer's presence names: only the known fields, so nothing else from the peer is passed on. */
function readActor(value: unknown): Actor | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { kind, id, model, runId } = value as Record<string, unknown>;
  if (!isShortString(id) || (kind !== "user" && kind !== "agent" && kind !== "system")) return undefined;
  return { kind, id, ...(isShortString(model) ? { model } : {}), ...(isShortString(runId) ? { runId } : {}) };
}

/** A colour that is safe to put in a style: a hex colour, a name, or an rgb()/hsl() call. */
function isPlainColor(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && /^(#[0-9a-f]{3,8}|[a-z]+|(rgb|hsl)a?\([0-9.,%\s/]+\)|oklch\([0-9.,%\s/]+\))$/i.test(value);
}
