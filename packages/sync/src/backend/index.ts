// What puts a @molat/backend Backend behind an editor. Its own entry, so a server using @molat/sync loads no browser storage.
export { connectBackend, type BackendEditorElement, type ConnectedDocument, type ConnectOptions } from "./connect-backend.ts";
export { openCollaborative, type CollaborativeDocument, type CollaborativeOptions } from "./open-collaborative.ts";
export { openSaved, type SavedDocument, type SavedOptions, type SaveStatus } from "./open-saved.ts";
export { openLocal, type LocalDocument, type LocalOptions } from "./open-local.ts";
export type { PeerCaret } from "./peers.ts";
