// Confirmation latency: the time from an edit to the server's confirmation that it is stored, with N editors typing at
// once, against real Postgres. Run: MOLAT_BENCH_DATABASE_URL=postgres://… node apps/server/bench/confirm-latency.ts
// Snapshots go to S3 only on compaction, which this run never reaches, so no S3 is needed.
import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { createTokenAuthorizer, signToken } from "../src/auth.ts";
import { createPersistentStore, migrate } from "../src/persistent-store.ts";
import { messageType, savedSubprotocol } from "../src/room.ts";
import { createCollabServer, subprotocol } from "../src/server.ts";
import { TestClient } from "../test/collab-client.ts";

const databaseUrl = process.env.MOLAT_BENCH_DATABASE_URL;
if (!databaseUrl) throw new Error("set MOLAT_BENCH_DATABASE_URL");
const secret = "bench-secret-bench-secret-bench-secret";
const editsPerEditor = 50;
/** Time between one editor's edits: a fast typist sending a confirmation request after each keystroke. */
const pauseMs = 20;

const sql = postgres(databaseUrl, { max: 10, onnotice: () => {} });
await migrate(sql);
const s3 = new S3Client({ region: "us-east-1", endpoint: "http://127.0.0.1:1", forcePathStyle: true });
const server = createCollabServer({
  store: createPersistentStore(sql, s3, "unused"),
  authorize: createTokenAuthorizer(secret),
  maxMessageBytes: 1024 * 1024,
  flushIntervalMs: 200,
  compactAfterUpdates: 1_000_000,
});
const { port } = await server.listen(0, "127.0.0.1");

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

/** Waits for the next message of `type` (and, for sync, step 2) that `accept` takes. */
function next(client: TestClient, accept: (decoder: decoding.Decoder, type: number) => boolean): Promise<void> {
  return new Promise((resolve) => {
    const onMessage = (data: Buffer) => {
      const decoder = decoding.createDecoder(new Uint8Array(data));
      if (!accept(decoder, decoding.readVarUint(decoder))) return;
      client.ws.off("message", onMessage);
      resolve();
    };
    client.ws.on("message", onMessage);
  });
}

async function editor(documentId: string, actor: string, by: "step2" | "saved"): Promise<number[]> {
  const token = signToken(secret, { sub: actor, doc: documentId, access: "edit", exp: Math.floor(Date.now() / 1000) + 600 });
  const protocols = by === "saved" ? [subprotocol, savedSubprotocol] : [subprotocol];
  const client = new TestClient(`ws://127.0.0.1:${port}/collab/${documentId}`, [...protocols, `molat.token.${token}`]);
  await client.synced;
  const latencies: number[] = [];
  const body = client.doc.getText("body");
  for (let i = 0; i < editsPerEditor; i++) {
    const confirmed =
      by === "step2"
        ? next(client, (decoder, type) => type === messageType.sync && decoding.readVarUint(decoder) === syncProtocol.messageYjsSyncStep2)
        : next(client, (decoder, type) => type === messageType.saved && decoding.readVarUint(decoder) >= i + 1);
    const started = performance.now();
    body.insert(body.length, "x");
    if (by === "step2") {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageType.sync);
      syncProtocol.writeSyncStep1(encoder, client.doc);
      client.send(encoding.toUint8Array(encoder));
    }
    await confirmed;
    latencies.push(performance.now() - started);
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  await client.close();
  return latencies;
}

console.log("| Editors | Documents | Confirmed by | Edits | p50 ms | p95 ms | max ms |");
console.log("|---|---|---|---|---|---|---|");
for (const by of ["step2", "saved"] as const) {
  for (const [editors, documents] of [
    [1, 1],
    [10, 1],
    [50, 1],
    [50, 50],
    [200, 20],
  ] as const) {
    const run = `${Date.now()}-${by}-${editors}-${documents}`;
    const results = await Promise.all(Array.from({ length: editors }, (_, i) => editor(`bench-${run}-${i % documents}`, `editor-${i}`, by)));
    const all = results.flat().sort((a, b) => a - b);
    const ms = (value: number) => value.toFixed(1);
    console.log(`| ${editors} | ${documents} | ${by === "step2" ? "sync step 2" : "`saved` count"} | ${all.length} | ${ms(percentile(all, 50))} | ${ms(percentile(all, 95))} | ${ms(all.at(-1)!)} |`);
  }
}
await server.close();
await sql.end();
s3.destroy();
