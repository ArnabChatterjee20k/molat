// The server side, for Node only: import it from "@molat/example-backend-rest-sse/server".
export { createSyncServer, defaultMaxUpdateBytes, type Access, type ServerClock, type SyncServerOptions, type User } from "./server.ts";
export { backupDocument, deleteReplacedUpdates } from "./operator.ts";
