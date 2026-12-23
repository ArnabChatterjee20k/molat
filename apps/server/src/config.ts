import { defaultLimits, type Rate } from "./limits.ts";
import { defaultMaxAssetBytes } from "./assets.ts";
import { defaultImageLimits, type ImageLimits } from "./image.ts";
import { defaultUnfurlLimits, type UnfurlLimits } from "./unfurl.ts";

/** Server settings, read from MOLAT_* environment variables. The PR lists each one. */
export interface Config {
  host: string;
  port: number;
  databaseUrl: string;
  s3: {
    endpoint: string | undefined;
    region: string;
    bucket: string;
    accessKeyId: string | undefined;
    secretAccessKey: string | undefined;
    forcePathStyle: boolean;
  };
  authSecret: string;
  maxMessageBytes: number;
  flushIntervalMs: number;
  compactAfterUpdates: number;
  maxDocumentBytes: number;
  messageRate: Rate;
  byteRate: Rate;
  maxConnectionsPerActor: number;
  syncRequestRate: Rate;
  encodeIntervalMs: number;
  roomIdleMs: number;
  maxIdleRooms: number;
  /** When set, /metrics asks for it as a bearer token. */
  metricsToken: string | undefined;
  /** POST /mcp/<documentId>. Off removes the route, so agents cannot connect. */
  mcp: { isEnabled: boolean };
  /** Chart data on other hosts. Off keeps the server from fetching it: charts that follow a URL show the data they have, and charts with a data file are their title in a slides download. */
  chartUrls: { isEnabled: boolean };
  /** GET /unfurl. Off removes the route, so the server makes no requests for clients. */
  unfurl: { isEnabled: boolean; limits: UnfurlLimits; cacheEntries: number; cacheBytes: number; cacheSeconds: number };
  /** GET /image. Off removes the route, so card and thumbnail images load from their own hosts. */
  images: { isEnabled: boolean; limits: ImageLimits; cacheSeconds: number };
  /** POST /assets/<documentId> and GET /assets/<documentId>/<name>: image uploads kept in the S3 bucket. Off removes the routes. */
  assets: { isEnabled: boolean; maxBytes: number };
  /** How many proxies in front of the server append to X-Forwarded-For; 0 uses the socket's peer. */
  trustedProxies: number;
  /** Accept the deprecated `?token=` query parameter. */
  acceptQueryToken: boolean;
  /** How often open connections are authorized again; 0 turns it off. */
  reauthorizeIntervalMs: number;
  /** How long failing re-authorizations keep a connection open; 0 keeps it open. */
  reauthorizeMaxStaleMs: number;
  /** When set, serves `POST /admin/reauthorize` and the restore endpoints behind it. */
  adminToken: string | undefined;
  /** A snapshot of an edited document is written, and kept as a restore point, at most this far apart. */
  restorePointIntervalMs: number;
  /** How long restore points are kept. */
  restorePointKeepMs: number;
}

const minimumSecretLength = 32;
const minimumMetricsTokenLength = 16;

/** Reads the config, or throws one error naming every missing or invalid variable. */
export function readConfig(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];
  const required = (name: string): string => {
    const value = env[name];
    if (!value) problems.push(`${name} is required`);
    return value ?? "";
  };
  const integer = (name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be an integer from ${min} to ${max}, got "${raw}"`);
      return fallback;
    }
    return value;
  };
  const optional = (name: string): string | undefined => env[name] || undefined;

  const endpoint = optional("MOLAT_S3_ENDPOINT");
  const pathStyle = optional("MOLAT_S3_FORCE_PATH_STYLE");
  if (pathStyle !== undefined && pathStyle !== "true" && pathStyle !== "false") {
    problems.push(`MOLAT_S3_FORCE_PATH_STYLE must be "true" or "false", got "${pathStyle}"`);
  }
  const accessKeyId = optional("MOLAT_S3_ACCESS_KEY_ID");
  const secretAccessKey = optional("MOLAT_S3_SECRET_ACCESS_KEY");
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) {
    problems.push("MOLAT_S3_ACCESS_KEY_ID and MOLAT_S3_SECRET_ACCESS_KEY must be set together");
  }
  const imagesSwitch = optional("MOLAT_IMAGES");
  if (imagesSwitch !== undefined && imagesSwitch !== "on" && imagesSwitch !== "off") {
    problems.push(`MOLAT_IMAGES must be "on" or "off", got "${imagesSwitch}"`);
  }
  const mcpSwitch = optional("MOLAT_MCP");
  if (mcpSwitch !== undefined && mcpSwitch !== "on" && mcpSwitch !== "off") {
    problems.push(`MOLAT_MCP must be "on" or "off", got "${mcpSwitch}"`);
  }
  const chartUrlsSwitch = optional("MOLAT_CHART_URLS");
  if (chartUrlsSwitch !== undefined && chartUrlsSwitch !== "on" && chartUrlsSwitch !== "off") {
    problems.push(`MOLAT_CHART_URLS must be "on" or "off", got "${chartUrlsSwitch}"`);
  }
  const unfurlSwitch = optional("MOLAT_UNFURL");
  if (unfurlSwitch !== undefined && unfurlSwitch !== "on" && unfurlSwitch !== "off") {
    problems.push(`MOLAT_UNFURL must be "on" or "off", got "${unfurlSwitch}"`);
  }
  const assetsSwitch = optional("MOLAT_ASSETS");
  if (assetsSwitch !== undefined && assetsSwitch !== "on" && assetsSwitch !== "off") {
    problems.push(`MOLAT_ASSETS must be "on" or "off", got "${assetsSwitch}"`);
  }
  const acceptQueryToken = optional("MOLAT_ACCEPT_QUERY_TOKEN");
  if (acceptQueryToken !== undefined && acceptQueryToken !== "true" && acceptQueryToken !== "false") {
    problems.push(`MOLAT_ACCEPT_QUERY_TOKEN must be "true" or "false", got "${acceptQueryToken}"`);
  }
  const reauthorizeIntervalMs = integer("MOLAT_REAUTHORIZE_INTERVAL_MS", 60_000, 0, 24 * 60 * 60 * 1000);
  if (reauthorizeIntervalMs > 0 && reauthorizeIntervalMs < 1000) {
    problems.push("MOLAT_REAUTHORIZE_INTERVAL_MS must be 0 or at least 1000");
  }
  const reauthorizeMaxStaleMs = integer("MOLAT_REAUTHORIZE_MAX_STALE_MS", 15 * 60 * 1000, 0, 7 * 24 * 60 * 60 * 1000);
  if (reauthorizeMaxStaleMs > 0 && reauthorizeMaxStaleMs < reauthorizeIntervalMs) {
    problems.push("MOLAT_REAUTHORIZE_MAX_STALE_MS must be 0 or at least MOLAT_REAUTHORIZE_INTERVAL_MS");
  }
  const adminToken = optional("MOLAT_ADMIN_TOKEN");
  if (adminToken !== undefined && adminToken.length < minimumSecretLength) {
    problems.push(`MOLAT_ADMIN_TOKEN must be at least ${minimumSecretLength} characters`);
  }
  const authSecret = required("MOLAT_AUTH_SECRET");
  if (authSecret && authSecret.length < minimumSecretLength) {
    problems.push(`MOLAT_AUTH_SECRET must be at least ${minimumSecretLength} characters`);
  }

  const maxMessageBytes = integer("MOLAT_MAX_MESSAGE_BYTES", 1024 * 1024, 1024, 64 * 1024 * 1024);
  const byteBurst = integer("MOLAT_BYTE_BURST", defaultLimits.byteRate.burst, 1024);
  if (byteBurst < maxMessageBytes) {
    problems.push(`MOLAT_BYTE_BURST must be at least MOLAT_MAX_MESSAGE_BYTES (${maxMessageBytes}), or the largest messages are always refused`);
  }
  const metricsToken = optional("MOLAT_METRICS_TOKEN");
  if (metricsToken !== undefined && metricsToken.length < minimumMetricsTokenLength) {
    problems.push(`MOLAT_METRICS_TOKEN must be at least ${minimumMetricsTokenLength} characters`);
  }

  const config: Config = {
    host: env.MOLAT_HOST || "0.0.0.0",
    port: integer("MOLAT_PORT", 8080, 0, 65535),
    databaseUrl: required("MOLAT_DATABASE_URL"),
    s3: {
      endpoint,
      region: env.MOLAT_S3_REGION || "us-east-1",
      bucket: required("MOLAT_S3_BUCKET"),
      accessKeyId,
      secretAccessKey,
      forcePathStyle: pathStyle === undefined ? endpoint !== undefined : pathStyle === "true",
    },
    authSecret,
    maxMessageBytes,
    flushIntervalMs: integer("MOLAT_FLUSH_INTERVAL_MS", 200, 0, 60_000),
    compactAfterUpdates: integer("MOLAT_COMPACT_AFTER_UPDATES", 500, 1),
    maxDocumentBytes: integer("MOLAT_MAX_DOCUMENT_BYTES", defaultLimits.maxDocumentBytes, 1024, 1024 * 1024 * 1024),
    messageRate: {
      perSecond: integer("MOLAT_MESSAGES_PER_SECOND", defaultLimits.messageRate.perSecond, 1),
      burst: integer("MOLAT_MESSAGE_BURST", defaultLimits.messageRate.burst, 1),
    },
    byteRate: { perSecond: integer("MOLAT_BYTES_PER_SECOND", defaultLimits.byteRate.perSecond, 1024), burst: byteBurst },
    maxConnectionsPerActor: integer("MOLAT_MAX_CONNECTIONS_PER_ACTOR", defaultLimits.maxConnectionsPerActor, 1),
    syncRequestRate: {
      perSecond: integer("MOLAT_SYNC_REQUESTS_PER_MINUTE", defaultLimits.syncRequestRate.perSecond * 60, 1) / 60,
      burst: integer("MOLAT_SYNC_REQUEST_BURST", defaultLimits.syncRequestRate.burst, 1),
    },
    encodeIntervalMs: integer("MOLAT_ENCODE_INTERVAL_MS", 250, 0, 60_000),
    roomIdleMs: integer("MOLAT_ROOM_IDLE_MS", 5000, 0, 60 * 60 * 1000),
    maxIdleRooms: integer("MOLAT_MAX_IDLE_ROOMS", 1000, 0, 1_000_000),
    metricsToken,
    mcp: { isEnabled: mcpSwitch !== "off" },
    chartUrls: { isEnabled: chartUrlsSwitch !== "off" },
    unfurl: {
      isEnabled: unfurlSwitch !== "off",
      limits: {
        actorRate: {
          perSecond: integer("MOLAT_UNFURL_ACTOR_PER_SECOND", defaultUnfurlLimits.actorRate.perSecond, 1, 10_000),
          burst: integer("MOLAT_UNFURL_ACTOR_BURST", defaultUnfurlLimits.actorRate.burst, 1, 100_000),
        },
        addressRate: {
          perSecond: integer("MOLAT_UNFURL_ADDRESS_PER_SECOND", defaultUnfurlLimits.addressRate.perSecond, 1, 10_000),
          burst: integer("MOLAT_UNFURL_ADDRESS_BURST", defaultUnfurlLimits.addressRate.burst, 1, 100_000),
        },
        maxConcurrent: integer("MOLAT_UNFURL_MAX_CONCURRENT", defaultUnfurlLimits.maxConcurrent, 1, 1024),
        maxRunningPerActor: integer("MOLAT_UNFURL_MAX_RUNNING_PER_ACTOR", defaultUnfurlLimits.maxRunningPerActor, 1, 1024),
        maxQueued: integer("MOLAT_UNFURL_MAX_QUEUED", defaultUnfurlLimits.maxQueued, 0, 100_000),
        maxInProgressPerActor: integer("MOLAT_UNFURL_MAX_IN_PROGRESS_PER_ACTOR", defaultUnfurlLimits.maxInProgressPerActor, 1, 100_000),
        maxInProgressPerAddress: integer("MOLAT_UNFURL_MAX_IN_PROGRESS_PER_ADDRESS", defaultUnfurlLimits.maxInProgressPerAddress, 1, 100_000),
        queueTimeoutMs: integer("MOLAT_UNFURL_QUEUE_SECONDS", defaultUnfurlLimits.queueTimeoutMs / 1000, 1, 120) * 1000,
      },
      cacheEntries: integer("MOLAT_UNFURL_CACHE_ENTRIES", 10_000, 1, 100_000),
      cacheBytes: integer("MOLAT_UNFURL_CACHE_BYTES", 32 * 1024 * 1024, 1024 * 1024, 1024 * 1024 * 1024),
      cacheSeconds: integer("MOLAT_UNFURL_CACHE_SECONDS", 86_400, 0, 30 * 86_400),
    },
    images: {
      isEnabled: imagesSwitch !== "off",
      limits: {
        addressRate: {
          perSecond: integer("MOLAT_IMAGE_ADDRESS_PER_SECOND", defaultImageLimits.addressRate.perSecond, 1, 10_000),
          burst: integer("MOLAT_IMAGE_ADDRESS_BURST", defaultImageLimits.addressRate.burst, 1, 100_000),
        },
        maxConcurrent: integer("MOLAT_IMAGE_MAX_CONCURRENT", defaultImageLimits.maxConcurrent, 1, 1024),
        maxRunningPerAddress: integer("MOLAT_IMAGE_MAX_RUNNING_PER_ADDRESS", defaultImageLimits.maxRunningPerAddress, 1, 1024),
        maxQueued: integer("MOLAT_IMAGE_MAX_QUEUED", defaultImageLimits.maxQueued, 0, 100_000),
        maxInProgressPerAddress: integer("MOLAT_IMAGE_MAX_IN_PROGRESS_PER_ADDRESS", defaultImageLimits.maxInProgressPerAddress, 1, 100_000),
        queueTimeoutMs: integer("MOLAT_IMAGE_QUEUE_SECONDS", defaultImageLimits.queueTimeoutMs / 1000, 1, 120) * 1000,
        maxBytes: integer("MOLAT_IMAGE_MAX_BYTES", defaultImageLimits.maxBytes, 1024, 64 * 1024 * 1024),
        maxPixels: integer("MOLAT_IMAGE_MAX_PIXELS", defaultImageLimits.maxPixels, 1, 268_435_456),
        cacheBytes: integer("MOLAT_IMAGE_CACHE_BYTES", defaultImageLimits.cacheBytes, 0, 4 * 1024 * 1024 * 1024),
      },
      cacheSeconds: integer("MOLAT_IMAGE_CACHE_SECONDS", 86_400, 60, 30 * 86_400),
    },
    assets: { isEnabled: assetsSwitch !== "off", maxBytes: integer("MOLAT_ASSETS_MAX_BYTES", defaultMaxAssetBytes, 1024, 64 * 1024 * 1024) },
    trustedProxies: integer("MOLAT_TRUSTED_PROXIES", 0, 0, 16),
    acceptQueryToken: acceptQueryToken !== "false",
    reauthorizeIntervalMs,
    reauthorizeMaxStaleMs,
    adminToken,
    restorePointIntervalMs: integer("MOLAT_RESTORE_POINT_INTERVAL_MS", 60 * 60_000, 60_000, 7 * 24 * 60 * 60_000),
    restorePointKeepMs: integer("MOLAT_RESTORE_POINT_DAYS", 30, 1, 3650) * 24 * 60 * 60_000,
  };
  if (problems.length > 0) throw new Error(`Invalid configuration:\n- ${problems.join("\n- ")}`);
  return config;
}
