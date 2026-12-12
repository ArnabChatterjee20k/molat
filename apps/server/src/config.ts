import { defaultLimits, type Rate } from "./limits.ts";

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
  /** When set, /metrics asks for it as a bearer token. */
  metricsToken: string | undefined;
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
    metricsToken,
  };
  if (problems.length > 0) throw new Error(`Invalid configuration:\n- ${problems.join("\n- ")}`);
  return config;
}
