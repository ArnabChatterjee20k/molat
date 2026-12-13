// Runs the example server as its own process, so a test can crash it with SIGKILL. Prints the port it listens on.
// Usage: node test/serve.ts <database path> <max update bytes> [port]
import { createSyncServer } from "../src/server.ts";
import { accessFor, userFor } from "./accounts.ts";

const [databasePath, maxUpdateBytes, port] = process.argv.slice(2);
const server = createSyncServer({ databasePath: databasePath!, userFor, accessFor, maxUpdateBytes: Number(maxUpdateBytes) });
server.listen(Number(port ?? 0), "127.0.0.1", () => {
  const address = server.address();
  if (typeof address === "object" && address !== null) console.log(`listening ${address.port}`);
});
