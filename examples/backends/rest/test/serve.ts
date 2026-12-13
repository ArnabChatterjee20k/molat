// Runs the example server as its own process, so a test can crash it with SIGKILL. Prints the port it listens on.
// Usage: node test/serve.ts <database path> [port]
import { createRestServer } from "../src/server.ts";
import { accessFor, userFor } from "./accounts.ts";

const [databasePath, port] = process.argv.slice(2);
const server = createRestServer({ databasePath: databasePath!, userFor, accessFor, maxDocumentBytes: 64 * 1024 });
server.listen(Number(port ?? 0), "127.0.0.1", () => {
  const address = server.address();
  if (typeof address === "object" && address !== null) console.log(`listening ${address.port}`);
});
