// Every part of the @molat/backend contract this example covers, in one Backend for the editor.
import type { Backend, Identity } from "@molat/backend";
import { createAppwriteAssetStore } from "./asset-store.ts";
import { createAppwriteDocumentStore } from "./document-store.ts";
import { createAppwritePresenceChannel } from "./presence-channel.ts";
import type { AppwriteProject } from "./session.ts";
import { createAppwriteUpdateChannel } from "./update-channel.ts";

/**
 * A Backend on Appwrite: realtime updates and presence, plus whole-document saves (used for conflict drafts) and
 * uploads. `identity` is your app's; the client must already be signed in.
 */
export function createAppwriteBackend(project: AppwriteProject, identity: Identity): Backend {
  return {
    identity,
    documents: createAppwriteDocumentStore(project),
    updates: (documentId) => createAppwriteUpdateChannel(project, documentId),
    presence: (documentId) => createAppwritePresenceChannel(project, documentId),
    assets: createAppwriteAssetStore(project),
  };
}
