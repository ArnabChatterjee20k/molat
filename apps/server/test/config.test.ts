import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config.ts";

const minimal = {
  MOLAT_DATABASE_URL: "postgres://molat:molat@localhost:5432/molat",
  MOLAT_S3_BUCKET: "molat",
  MOLAT_AUTH_SECRET: "x".repeat(32),
};

describe("readConfig", () => {
  it("fills defaults around the required variables", () => {
    expect(readConfig(minimal)).toEqual({
      host: "0.0.0.0",
      port: 8080,
      databaseUrl: minimal.MOLAT_DATABASE_URL,
      s3: { endpoint: undefined, region: "us-east-1", bucket: "molat", accessKeyId: undefined, secretAccessKey: undefined, forcePathStyle: false },
      authSecret: minimal.MOLAT_AUTH_SECRET,
      maxMessageBytes: 1024 * 1024,
      flushIntervalMs: 200,
      compactAfterUpdates: 500,
      maxDocumentBytes: 8 * 1024 * 1024,
      messageRate: { perSecond: 200, burst: 2000 },
      byteRate: { perSecond: 2 * 1024 * 1024, burst: 32 * 1024 * 1024 },
      maxConnectionsPerActor: 500,
      syncRequestRate: { perSecond: 0.1, burst: 4 },
      encodeIntervalMs: 250,
      roomIdleMs: 5000,
      metricsToken: undefined,
      acceptQueryToken: true,
      reauthorizeIntervalMs: 60_000,
      reauthorizeMaxStaleMs: 900_000,
      adminToken: undefined,
    });
  });

  it("reads the limits and the metrics token", () => {
    const config = readConfig({
      ...minimal,
      MOLAT_MAX_DOCUMENT_BYTES: "1048576",
      MOLAT_MESSAGES_PER_SECOND: "50",
      MOLAT_MESSAGE_BURST: "100",
      MOLAT_BYTES_PER_SECOND: "1048576",
      MOLAT_BYTE_BURST: "2097152",
      MOLAT_MAX_CONNECTIONS_PER_ACTOR: "10",
      MOLAT_SYNC_REQUESTS_PER_MINUTE: "30",
      MOLAT_SYNC_REQUEST_BURST: "8",
      MOLAT_ENCODE_INTERVAL_MS: "100",
      MOLAT_ROOM_IDLE_MS: "0",
      MOLAT_METRICS_TOKEN: "m".repeat(16),
    });
    expect(config).toMatchObject({
      maxDocumentBytes: 1048576,
      messageRate: { perSecond: 50, burst: 100 },
      byteRate: { perSecond: 1048576, burst: 2097152 },
      maxConnectionsPerActor: 10,
      syncRequestRate: { perSecond: 0.5, burst: 8 },
      encodeIntervalMs: 100,
      roomIdleMs: 0,
      metricsToken: "m".repeat(16),
    });
  });

  it("refuses a byte burst smaller than the largest message, and a short metrics token", () => {
    expect(() => readConfig({ ...minimal, MOLAT_BYTE_BURST: "1024" })).toThrowError(/MOLAT_BYTE_BURST must be at least MOLAT_MAX_MESSAGE_BYTES/);
    expect(() => readConfig({ ...minimal, MOLAT_METRICS_TOKEN: "short" })).toThrowError(/MOLAT_METRICS_TOKEN must be at least 16/);
    expect(() => readConfig({ ...minimal, MOLAT_MESSAGES_PER_SECOND: "0" })).toThrowError(/MOLAT_MESSAGES_PER_SECOND/);
  });

  it("reads the token settings", () => {
    expect(
      readConfig({ ...minimal, MOLAT_ACCEPT_QUERY_TOKEN: "false", MOLAT_REAUTHORIZE_INTERVAL_MS: "0", MOLAT_ADMIN_TOKEN: "a".repeat(32) }),
    ).toMatchObject({ acceptQueryToken: false, reauthorizeIntervalMs: 0, adminToken: "a".repeat(32) });
    expect(() => readConfig({ ...minimal, MOLAT_ACCEPT_QUERY_TOKEN: "no" })).toThrowError(/MOLAT_ACCEPT_QUERY_TOKEN must be "true" or "false"/);
    expect(() => readConfig({ ...minimal, MOLAT_ADMIN_TOKEN: "short" })).toThrowError(/MOLAT_ADMIN_TOKEN must be at least 32/);
    expect(() => readConfig({ ...minimal, MOLAT_REAUTHORIZE_INTERVAL_MS: "500" })).toThrowError(/MOLAT_REAUTHORIZE_INTERVAL_MS must be 0 or at least 1000/);
    expect(readConfig({ ...minimal, MOLAT_REAUTHORIZE_MAX_STALE_MS: "0" }).reauthorizeMaxStaleMs).toBe(0);
    expect(() => readConfig({ ...minimal, MOLAT_REAUTHORIZE_MAX_STALE_MS: "30000" })).toThrowError(/MOLAT_REAUTHORIZE_MAX_STALE_MS must be 0 or at least/);
  });

  it("uses path-style S3 addressing when a custom endpoint is set, unless told otherwise", () => {
    expect(readConfig({ ...minimal, MOLAT_S3_ENDPOINT: "http://minio:9000" }).s3.forcePathStyle).toBe(true);
    expect(readConfig({ ...minimal, MOLAT_S3_ENDPOINT: "http://minio:9000", MOLAT_S3_FORCE_PATH_STYLE: "false" }).s3.forcePathStyle).toBe(false);
  });

  it("names every missing or invalid variable in one error", () => {
    expect(() => readConfig({ MOLAT_AUTH_SECRET: "short", MOLAT_PORT: "abc", MOLAT_S3_ACCESS_KEY_ID: "k" })).toThrowError(
      /MOLAT_AUTH_SECRET must be at least 32[\s\S]*MOLAT_DATABASE_URL is required[\s\S]*MOLAT_S3_BUCKET is required/,
    );
    expect(() => readConfig({ ...minimal, MOLAT_PORT: "70000" })).toThrowError(/MOLAT_PORT/);
    expect(() => readConfig({ ...minimal, MOLAT_S3_ACCESS_KEY_ID: "k" })).toThrowError(/must be set together/);
    expect(() => readConfig({ ...minimal, MOLAT_COMPACT_AFTER_UPDATES: "0" })).toThrowError(/MOLAT_COMPACT_AFTER_UPDATES/);
  });
});
