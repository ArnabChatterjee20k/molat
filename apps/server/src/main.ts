import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";
import { memoryCache } from "@molat/embeds/server";
import { createTokenAuthorizer } from "./auth.ts";
import { createS3AssetStorage } from "./assets.ts";
import { readConfig } from "./config.ts";
import { logEvent } from "./log.ts";
import { createPersistentStore, migrate } from "./persistent-store.ts";
import { createCollabServer } from "./server.ts";

let config;
try {
  config = readConfig(process.env);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
// connect_timeout (seconds) keeps one stuck connection attempt from outlasting the 20 s shutdown save deadline.
const sql = postgres(config.databaseUrl, { max: 10, connect_timeout: 5, onnotice: () => {} });
const applied = await migrate(sql);
logEvent("info", "migrations.applied", { applied });

const s3 = new S3Client({
  region: config.s3.region,
  forcePathStyle: config.s3.forcePathStyle,
  ...(config.s3.endpoint ? { endpoint: config.s3.endpoint } : {}),
  ...(config.s3.accessKeyId && config.s3.secretAccessKey
    ? { credentials: { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey } }
    : {}),
});

const server = createCollabServer({
  store: createPersistentStore(sql, s3, config.s3.bucket, { intervalMs: config.restorePointIntervalMs, keepMs: config.restorePointKeepMs }),
  authorize: createTokenAuthorizer(config.authSecret),
  maxMessageBytes: config.maxMessageBytes,
  flushIntervalMs: config.flushIntervalMs,
  compactAfterUpdates: config.compactAfterUpdates,
  maxDocumentBytes: config.maxDocumentBytes,
  messageRate: config.messageRate,
  byteRate: config.byteRate,
  maxConnectionsPerActor: config.maxConnectionsPerActor,
  syncRequestRate: config.syncRequestRate,
  encodeIntervalMs: config.encodeIntervalMs,
  roomIdleMs: config.roomIdleMs,
  maxIdleRooms: config.maxIdleRooms,
  ...(config.metricsToken ? { metricsToken: config.metricsToken } : {}),
  trustedProxies: config.trustedProxies,
  ...(config.images.isEnabled ? { images: { limits: config.images.limits, cacheSeconds: config.images.cacheSeconds } } : {}),
  ...(config.unfurl.isEnabled
    ? { unfurl: { limits: config.unfurl.limits, cache: memoryCache(config.unfurl.cacheEntries, Date.now, config.unfurl.cacheBytes), cacheSeconds: config.unfurl.cacheSeconds } }
    : {}),
  ...(config.chartUrls.isEnabled ? { chartUrls: {} } : {}),
  ...(config.mcp.isEnabled ? { mcp: {} } : {}),
  // Read access is enough to read the document over the WebSocket, so a download of it needs no switch of its own.
  slidesExport: { hasChartFiles: config.chartUrls.isEnabled },
  ...(config.assets.isEnabled ? { assets: { storage: createS3AssetStorage(s3, config.s3.bucket), maxBytes: config.assets.maxBytes } } : {}),
  acceptQueryToken: config.acceptQueryToken,
  reauthorizeIntervalMs: config.reauthorizeIntervalMs,
  reauthorizeMaxStaleMs: config.reauthorizeMaxStaleMs,
  ...(config.adminToken ? { adminToken: config.adminToken } : {}),
  snapshotIntervalMs: config.restorePointIntervalMs,
});
const address = await server.listen(config.port, config.host);
logEvent("info", "server.listening", { host: address.address, port: address.port });

let isStopping = false;
async function stop(signal: string): Promise<void> {
  if (isStopping) return;
  isStopping = true;
  logEvent("info", "server.stopping", { signal });
  try {
    await server.close();
    await sql.end({ timeout: 5 });
    s3.destroy();
    logEvent("info", "server.stopped");
    process.exit(0);
  } catch (error) {
    logEvent("error", "server.stop_failed", { error });
    process.exit(1);
  }
}
process.on("SIGTERM", () => void stop("SIGTERM"));
process.on("SIGINT", () => void stop("SIGINT"));
