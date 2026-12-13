// The example server in a child process, on a database in a temp directory, with a real crash for `restart`.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface ServerProcess {
  /** `http://127.0.0.1:<port>`; the same after a crash. */
  readonly baseUrl: string;
  /** The SQLite file, for the operator scripts. */
  readonly databasePath: string;
  /** SIGKILL, then start again on the same database and port. */
  crash(): Promise<void>;
  close(): Promise<void>;
}

const serveScript = fileURLToPath(new URL("./serve.ts", import.meta.url));

export async function startServerProcess(maxUpdateBytes: number): Promise<ServerProcess> {
  const directory = mkdtempSync(join(tmpdir(), "molat-rest-sse-"));
  const databasePath = join(directory, "documents.sqlite");
  let child: ChildProcess;
  let port = 0;

  async function start(): Promise<void> {
    child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", serveScript, databasePath, String(maxUpdateBytes), String(port)], { stdio: ["ignore", "pipe", "inherit"] });
    port = await new Promise<number>((resolve, reject) => {
      let output = "";
      child.stdout!.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        const match = /listening (\d+)/.exec(output);
        if (match) resolve(Number(match[1]));
      });
      child.once("exit", (code) => reject(new Error(`the server exited with ${code} before listening`)));
    });
  }

  function stop(): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      child.once("exit", () => resolve());
      child.kill("SIGKILL");
    });
  }

  await start();
  return {
    databasePath,
    get baseUrl() {
      return `http://127.0.0.1:${port}`;
    },
    async crash() {
      await stop();
      await start();
    },
    async close() {
      await stop();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
