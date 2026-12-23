// Shows each of the demo's two people where the other one is, while the connection between their copies is up.
import type { MolatEditor } from "@molat/elements";
import type { Editor } from "@molat/engine";
import { createPresence, type YDocBinding } from "@molat/sync";
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import type * as Y from "yjs";
import { fromPeer, type CopyConnection } from "../../landing-demo/src/copy-connection.ts";

interface Person {
  readonly name: string;
  readonly ydoc: Y.Doc;
  readonly editor: Editor;
  readonly binding: YDocBinding;
  readonly element: MolatEditor;
}

export function shareCarets(a: Person, b: Person, connection: CopyConnection): void {
  const awareness = new Map([a, b].map((person) => [person, new Awareness(person.ydoc)]));
  for (const [person, other] of [[a, b], [b, a]] as const) {
    const own = awareness.get(person)!;
    const theirs = awareness.get(other)!;
    const presence = createPresence(own, { actor: person.editor.actor, binding: person.binding });
    const send = () => applyAwarenessUpdate(theirs, encodeAwarenessUpdate(own, [own.clientID]), fromPeer);

    // Until they have been in the text, their caret is nowhere.
    let hasBeenInText = false;
    const share = () => presence.setSelection(hasBeenInText ? person.editor.selection : null);
    person.editor.subscribe(({ actor }) => {
      hasBeenInText ||= actor.id === person.editor.actor.id;
      share();
    });
    own.on("update", (_change: unknown, origin: unknown) => {
      if (connection.isOnline && origin !== fromPeer) send();
    });
    connection.onChange(() => {
      const isThere = theirs.getStates().has(own.clientID);
      if (connection.isOnline && !isThere) share();
      else if (!connection.isOnline && isThere) removeAwarenessStates(theirs, [own.clientID], fromPeer);
    });

    const show = () => {
      person.element.peers = presence.peers().map(({ clientId, color, selection }) => ({
        peerId: String(clientId),
        name: other.name,
        color,
        caret: selection?.kind === "text" ? selection.head : null,
        selection,
      }));
    };
    presence.onChange(show);
    // Someone's caret can arrive before the text it is in.
    person.editor.subscribe(show);
  }
}
