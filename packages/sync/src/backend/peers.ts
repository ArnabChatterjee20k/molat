// Who else is in the document, and where their caret is, over a PresenceChannel.
import type { JsonValue, Editor, Point, Selection } from "@molat/engine";
import { maxPresenceStateBytes, type PresenceChannel, type PresencePeer, type PresenceState } from "@molat/backend";
import type * as Y from "yjs";
import type { YDocBinding } from "../binding.ts";
import { colorFor, resolveSelection, shareSelection } from "../presence.ts";
import type { ChangeAuthors } from "./change-authors.ts";

/** Someone else in the document. One person with two tabs is there twice. */
export interface DocumentPeer {
  readonly peerId: string;
  readonly name: string;
  readonly color: string;
  /** Where their caret is in this editor's document now; null when they have none here. */
  readonly caret: Point | null;
  /** What they have selected, when it is more than a caret; else null. */
  readonly selection: Selection | null;
}

export interface Peers {
  list(): readonly DocumentPeer[];
  close(): void;
}

/** At most this often: carets and edits can share one rate limit on the backend. */
const publishEveryMs = 200;

/** The client id and the caret, and with them the selection when there is more than a caret and it fits in a presence state. */
function stateOf(selection: Selection, binding: YDocBinding, clientId: number): PresenceState {
  const isText = selection.kind === "text";
  const caret = isText ? (binding.anchorPoint(selection.head) as JsonValue) : null;
  if (isText && selection.anchor.blockId === selection.head.blockId && selection.anchor.offset === selection.head.offset) return { caret, clientId };
  const state = { caret, clientId, selection: shareSelection(binding, selection) as JsonValue };
  return new TextEncoder().encode(JSON.stringify(state)).length <= maxPresenceStateBytes ? state : { caret, clientId };
}

/**
 * Publishes this editor's caret and selection, and reads the others'. Carets are tied to the text, so they follow edits.
 * The Y.Doc's client id goes along, so `authors` can tell who made each change.
 */
export function followPeers(channel: PresenceChannel, editor: Editor, binding: YDocBinding, ydoc: Y.Doc, authors: ChangeAuthors, onChange: () => void): Peers {
  let peers: readonly PresencePeer[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  function publish(): void {
    timer = undefined;
    // The channel publishes the latest state again when it reconnects.
    void channel.publish(stateOf(editor.selection, binding, ydoc.clientID)).catch(() => {});
  }

  const stopListening = editor.subscribe(() => {
    timer ??= setTimeout(publish, publishEveryMs);
  });
  channel.subscribe((next) => {
    peers = next;
    authors.note(next);
    onChange();
  });
  publish();

  return {
    list: () =>
      peers.map((peer) => ({
        peerId: peer.peerId,
        // Never a name from `state`: that is only what the peer says about itself.
        name: peer.isVerified ? (peer.displayName ?? peer.actor.id) : `${peer.actor.id} (unverified)`,
        color: peer.color ?? colorFor(peer.actor.id),
        // `resolveAnchor` checks what it is given, so a malformed caret is null.
        caret: binding.resolveAnchor(peer.state.caret),
        selection: resolveSelection(binding, peer.state.selection),
      })),
    close() {
      clearTimeout(timer);
      stopListening();
      channel.close();
    },
  };
}
