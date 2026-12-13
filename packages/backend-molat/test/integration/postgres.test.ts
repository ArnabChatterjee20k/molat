// The conformance kit against molat-server on real Postgres and MinIO. Start them with deploy/compose, then set
// MOLAT_TEST_DATABASE_URL (and MOLAT_TEST_S3_* if not using the compose defaults). Skipped when it is unset.
import { S3Client } from "@aws-sdk/client-s3";
import { createManualClock, describePresenceChannel, describeUpdateChannel } from "@molat/backend-conformance";
import { createPersistentStore, migrate } from "@molat/server";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe } from "vitest";
import { syncUpdateFraming } from "../../src/index.ts";
import { startServer, type TestServer } from "../molat-server.ts";
import { molatKnownGaps, presenceSubject, updateSubject } from "../subjects.ts";

const env = process.env;
const databaseUrl = env.MOLAT_TEST_DATABASE_URL;
const maxMessageBytes = 64 * 1024;

describe.skipIf(!databaseUrl)("@molat/backend-molat against molat-server on Postgres and MinIO", () => {
  let sql: Sql;
  let s3: S3Client;
  let server: TestServer;

  beforeAll(async () => {
    sql = postgres(databaseUrl!, { onnotice: () => {} });
    s3 = new S3Client({
      endpoint: env.MOLAT_TEST_S3_ENDPOINT ?? "http://127.0.0.1:9000",
      region: "us-east-1",
      forcePathStyle: true,
      credentials: {
        accessKeyId: env.MOLAT_TEST_S3_ACCESS_KEY_ID ?? "molat",
        secretAccessKey: env.MOLAT_TEST_S3_SECRET_ACCESS_KEY ?? "molat-dev-password",
      },
    });
    await migrate(sql);
    // Snapshots after every 3 update rows, so the rules also run across compactions into MinIO.
    server = await startServer({ store: createPersistentStore(sql, s3, env.MOLAT_TEST_S3_BUCKET ?? "molat"), maxMessageBytes, compactAfterUpdates: 3 });
  });

  afterAll(async () => {
    await server?.close();
    await sql?.end();
    s3?.destroy();
  });

  describeUpdateChannel(
    "molat-server on Postgres",
    { ...updateSubject(() => server, { maxMessageBytes }), maxUpdateBytes: maxMessageBytes - syncUpdateFraming, restart: () => server.crash() },
    { knownGaps: molatKnownGaps, timeoutMs: 5000 },
  );
  describePresenceChannel("molat-server on Postgres", presenceSubject(() => server, createManualClock(Date.now())), { timeoutMs: 5000 });
});
