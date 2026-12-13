// Kills a real molat-server process (SIGKILL) right after the server confirms an edit, restarts it, and checks the
// edit is there. Runs against real Postgres and MinIO, like collab.test.ts; skipped when MOLAT_TEST_DATABASE_URL is unset.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { signToken } from "../../src/auth.ts";
import { messageType, savedSubprotocol } from "../../src/room.ts";
import { subprotocol } from "../../src/server.ts";
import { TestClient } from "../collab-client.ts";

const env = process.env;
const databaseUrl = env.MOLAT_TEST_DATABASE_URL;
const secret = "crash-test-secret-crash-test-secret";
const main = fileURLToPath(new URL("../../src/main.ts", import.meta.url));

describe.skipIf(!databaseUrl)("a confirmed edit survives the server being killed", () => {
  const processes: ChildProcess[] = [];

  afterEach(() => {
    for (const child of processes.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  });

  /** Starts `node src/main.ts` on a free port and resolves with its address once it logs `server.listening`. */
  async function startServer(): Promise<{ child: ChildProcess; base: string }> {
    const child = spawn(process.execPath, [main], {
      env: {
        PATH: env.PATH,
        MOLAT_HOST: "127.0.0.1",
        MOLAT_PORT: "0",
        MOLAT_DATABASE_URL: databaseUrl,
        MOLAT_S3_ENDPOINT: env.MOLAT_TEST_S3_ENDPOINT ?? "http://127.0.0.1:9000",
        MOLAT_S3_FORCE_PATH_STYLE: "true",
        MOLAT_S3_BUCKET: env.MOLAT_TEST_S3_BUCKET ?? "molat",
        MOLAT_S3_ACCESS_KEY_ID: env.MOLAT_TEST_S3_ACCESS_KEY_ID ?? "molat",
        MOLAT_S3_SECRET_ACCESS_KEY: env.MOLAT_TEST_S3_SECRET_ACCESS_KEY ?? "molat-dev-password",
        MOLAT_AUTH_SECRET: secret,
        MOLAT_UNFURL: "off",
        // A minute between ordinary flushes: only a client waiting for confirmation makes the server write sooner.
        MOLAT_FLUSH_INTERVAL_MS: "60000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    processes.push(child);
    let errors = "";
    child.stderr!.on("data", (chunk: Buffer) => (errors += chunk.toString()));
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server did not start: ${errors}`)), 10_000);
      createInterface({ input: child.stdout! }).on("line", (line) => {
        const event = JSON.parse(line) as { event: string; port?: number };
        if (event.event === "server.listening") {
          clearTimeout(timer);
          resolve(event.port!);
        }
      });
      child.on("exit", (code) => reject(new Error(`server exited with ${code}: ${errors}`)));
    });
    return { child, base: `ws://127.0.0.1:${port}` };
  }

  function connect(base: string, documentId: string, actor: string, protocols: string[] = [subprotocol]): TestClient {
    const token = signToken(secret, { sub: actor, doc: documentId, access: "edit", exp: Math.floor(Date.now() / 1000) + 300 });
    return new TestClient(`${base}/collab/${documentId}`, [...protocols, `molat.token.${token}`]);
  }

  /** Sends sync step 1 and resolves when the server's step 2 arrives: the server's confirmation of the edits before it. */
  function confirm(client: TestClient): Promise<void> {
    return new Promise((resolve) => {
      const onMessage = (data: Buffer) => {
        const decoder = decoding.createDecoder(new Uint8Array(data));
        if (decoding.readVarUint(decoder) !== messageType.sync) return;
        if (decoding.readVarUint(decoder) !== syncProtocol.messageYjsSyncStep2) return;
        client.ws.off("message", onMessage);
        resolve();
      };
      client.ws.on("message", onMessage);
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageType.sync);
      syncProtocol.writeSyncStep1(encoder, client.doc);
      client.send(encoding.toUint8Array(encoder));
    });
  }

  /** Resolves with the first `saved` count at or above `count`. */
  function saved(client: TestClient, count: number): Promise<number> {
    return new Promise((resolve) => {
      const onMessage = (data: Buffer) => {
        const decoder = decoding.createDecoder(new Uint8Array(data));
        if (decoding.readVarUint(decoder) !== messageType.saved) return;
        const value = decoding.readVarUint(decoder);
        if (value < count) return;
        client.ws.off("message", onMessage);
        resolve(value);
      };
      client.ws.on("message", onMessage);
    });
  }

  async function kill(child: ChildProcess): Promise<void> {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
  }

  async function bodyAfterRestart(documentId: string): Promise<string> {
    const { child, base } = await startServer();
    const reader = connect(base, documentId, "reader");
    await reader.synced;
    const body = reader.doc.getText("body").toString();
    await reader.close();
    await kill(child);
    return body;
  }

  it("keeps an edit confirmed by sync step 2", { timeout: 60_000 }, async () => {
    const documentId = `crash-${randomUUID()}`;
    const { child, base } = await startServer();
    const editor = connect(base, documentId, "alice");
    await editor.synced;
    editor.doc.getText("body").insert(0, "confirmed before the crash");
    await confirm(editor);
    await kill(child);
    expect(await bodyAfterRestart(documentId)).toBe("confirmed before the crash");
  });

  it("keeps every edit counted in a saved message", { timeout: 60_000 }, async () => {
    const documentId = `crash-${randomUUID()}`;
    const { child, base } = await startServer();
    const editor = connect(base, documentId, "alice", [subprotocol, savedSubprotocol]);
    await editor.synced;
    for (let i = 0; i < 5; i++) editor.doc.getText("body").insert(editor.doc.getText("body").length, `${i}`);
    // The count covers every sync update message the client sent: its step 2 in the handshake, then one per edit.
    await saved(editor, 6);
    await kill(child);
    expect(await bodyAfterRestart(documentId)).toBe("01234");
  });
});
