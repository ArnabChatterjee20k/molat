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
}

const minimumSecretLength = 32;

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
    maxMessageBytes: integer("MOLAT_MAX_MESSAGE_BYTES", 1024 * 1024, 1024, 64 * 1024 * 1024),
    flushIntervalMs: integer("MOLAT_FLUSH_INTERVAL_MS", 200, 0, 60_000),
    compactAfterUpdates: integer("MOLAT_COMPACT_AFTER_UPDATES", 500, 1),
  };
  if (problems.length > 0) throw new Error(`Invalid configuration:\n- ${problems.join("\n- ")}`);
  return config;
}
