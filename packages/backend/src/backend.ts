import type { ModelProvider } from "@molat/ai";
import type { DocumentStore } from "./document-store.ts";
import type { Identity } from "./identity.ts";
import type { AssetStore, CommentStore, SuggestionDetailsStore, UnfurlService } from "./optional-stores.ts";
import type { PresenceChannel } from "./presence-channel.ts";
import type { UpdateChannel } from "./update-channel.ts";

/**
 * Everything the editor can use from a backend, in one object. Only `identity` is required; the editor turns off
 * what is missing:
 * - nothing else: local-only (with @molat/offline, the document is kept in the browser);
 * - `documents`: load and save whole documents, no realtime;
 * - `updates` (and `presence`): realtime collaboration. Content then goes through `updates` only.
 *
 * `updates` and `presence` are called once per open document, and the editor closes what they return when the
 * document closes.
 */
export interface Backend {
  readonly identity: Identity;
  readonly documents?: DocumentStore;
  updates?(documentId: string): UpdateChannel;
  presence?(documentId: string): PresenceChannel;
  /** @experimental See `CommentAnchor`. */
  readonly comments?: CommentStore;
  /** The reason, kind and other wordings of the document's suggestions. @experimental See `SuggestionDetailsStore`. */
  readonly suggestionDetails?: SuggestionDetailsStore;
  readonly assets?: AssetStore;
  readonly unfurl?: UnfurlService;
  /** The model the editor's AI features call, with the host's own key. */
  readonly ai?: ModelProvider;
}
