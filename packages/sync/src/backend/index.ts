// What puts a @molat/backend Backend behind <molat-editor>. Its own entry, so a server using @molat/sync loads no browser storage.
export { connectBackend, type ConnectedDocument, type ConnectOptions } from "./connect-backend.ts";
export { DocumentError, type DocumentErrorCode } from "./document-error.ts";
export type { DocumentPeer } from "./peers.ts";
export type { LocalDocument } from "./open-local.ts";
export type { RealtimeDocument } from "./open-realtime.ts";
export type { MergeHook, SavedDocument, SaveStatus } from "./open-saved.ts";
