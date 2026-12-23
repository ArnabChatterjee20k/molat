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
      maxIdleRooms: 1000,
      metricsToken: undefined,
      mcp: { isEnabled: true },
      chartUrls: { isEnabled: true },
      unfurl: {
        isEnabled: true,
        limits: {
          actorRate: { perSecond: 2, burst: 60 },
          addressRate: { perSecond: 10, burst: 300 },
          maxConcurrent: 16,
          maxRunningPerActor: 4,
          maxQueued: 1024,
          maxInProgressPerActor: 64,
          maxInProgressPerAddress: 256,
          queueTimeoutMs: 10_000,
        },
        cacheEntries: 10_000,
        cacheBytes: 32 * 1024 * 1024,
        cacheSeconds: 86_400,
      },
      images: {
        isEnabled: true,
        limits: {
          addressRate: { perSecond: 20, burst: 600 },
          maxConcurrent: 16,
          maxRunningPerAddress: 4,
          maxQueued: 512,
          maxInProgressPerAddress: 64,
          queueTimeoutMs: 10_000,
          maxBytes: 5 * 1024 * 1024,
          maxPixels: 40_000_000,
          cacheBytes: 64 * 1024 * 1024,
        },
        cacheSeconds: 86_400,
      },
      assets: { isEnabled: true, maxBytes: 10 * 1024 * 1024 },
      trustedProxies: 0,
      acceptQueryToken: true,
      reauthorizeIntervalMs: 60_000,
      reauthorizeMaxStaleMs: 900_000,
      restorePointIntervalMs: 3_600_000,
      restorePointKeepMs: 30 * 86_400_000,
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
      MOLAT_MAX_IDLE_ROOMS: "10",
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
      maxIdleRooms: 10,
      metricsToken: "m".repeat(16),
    });
  });

  it("refuses a byte burst smaller than the largest message, and a short metrics token", () => {
    expect(() => readConfig({ ...minimal, MOLAT_BYTE_BURST: "1024" })).toThrowError(/MOLAT_BYTE_BURST must be at least MOLAT_MAX_MESSAGE_BYTES/);
    expect(() => readConfig({ ...minimal, MOLAT_METRICS_TOKEN: "short" })).toThrowError(/MOLAT_METRICS_TOKEN must be at least 16/);
    expect(() => readConfig({ ...minimal, MOLAT_MESSAGES_PER_SECOND: "0" })).toThrowError(/MOLAT_MESSAGES_PER_SECOND/);
  });

  it("reads the image proxy settings, and refuses values that make no sense", () => {
    const config = readConfig({
      ...minimal,
      MOLAT_IMAGES: "off",
      MOLAT_IMAGE_ADDRESS_PER_SECOND: "5",
      MOLAT_IMAGE_ADDRESS_BURST: "50",
      MOLAT_IMAGE_MAX_CONCURRENT: "8",
      MOLAT_IMAGE_MAX_RUNNING_PER_ADDRESS: "2",
      MOLAT_IMAGE_MAX_QUEUED: "100",
      MOLAT_IMAGE_MAX_IN_PROGRESS_PER_ADDRESS: "10",
      MOLAT_IMAGE_QUEUE_SECONDS: "5",
      MOLAT_IMAGE_MAX_BYTES: "1048576",
      MOLAT_IMAGE_MAX_PIXELS: "1000000",
      MOLAT_IMAGE_CACHE_BYTES: "0",
      MOLAT_IMAGE_CACHE_SECONDS: "3600",
    });
    expect(config.images).toEqual({
      isEnabled: false,
      limits: {
        addressRate: { perSecond: 5, burst: 50 },
        maxConcurrent: 8,
        maxRunningPerAddress: 2,
        maxQueued: 100,
        maxInProgressPerAddress: 10,
        queueTimeoutMs: 5000,
        maxBytes: 1048576,
        maxPixels: 1_000_000,
        cacheBytes: 0,
      },
      cacheSeconds: 3600,
    });
    expect(() => readConfig({ ...minimal, MOLAT_IMAGES: "yes" })).toThrowError(/MOLAT_IMAGES must be "on" or "off"/);
    expect(() => readConfig({ ...minimal, MOLAT_IMAGE_MAX_BYTES: "100" })).toThrowError(/MOLAT_IMAGE_MAX_BYTES/);
    expect(() => readConfig({ ...minimal, MOLAT_IMAGE_MAX_PIXELS: "0" })).toThrowError(/MOLAT_IMAGE_MAX_PIXELS/);
    expect(() => readConfig({ ...minimal, MOLAT_IMAGE_CACHE_SECONDS: "1" })).toThrowError(/MOLAT_IMAGE_CACHE_SECONDS/);
  });

  it("turns the MCP endpoint off with MOLAT_MCP=off, and refuses other values", () => {
    expect((readConfig({ ...minimal, MOLAT_MCP: "off" }) as unknown as { mcp?: unknown }).mcp).toEqual({ isEnabled: false });
    expect((readConfig({ ...minimal, MOLAT_MCP: "on" }) as unknown as { mcp?: unknown }).mcp).toEqual({ isEnabled: true });
    expect(() => readConfig({ ...minimal, MOLAT_MCP: "maybe" })).toThrowError(/MOLAT_MCP must be "on" or "off"/);
  });

  it("stops fetching charts that follow a URL with MOLAT_CHART_URLS=off, and refuses other values", () => {
    expect(readConfig(minimal).chartUrls.isEnabled).toBe(true);
    expect(readConfig({ ...minimal, MOLAT_CHART_URLS: "off" }).chartUrls.isEnabled).toBe(false);
    expect(() => readConfig({ ...minimal, MOLAT_CHART_URLS: "no" })).toThrowError(/MOLAT_CHART_URLS must be "on" or "off"/);
  });

  it("turns image uploads off with MOLAT_ASSETS=off, sets their size cap, and refuses other values", () => {
    expect(readConfig({ ...minimal, MOLAT_ASSETS: "off" }).assets.isEnabled).toBe(false);
    expect(readConfig({ ...minimal, MOLAT_ASSETS_MAX_BYTES: "2048" }).assets).toEqual({ isEnabled: true, maxBytes: 2048 });
    expect(() => readConfig({ ...minimal, MOLAT_ASSETS: "maybe" })).toThrowError(/MOLAT_ASSETS must be "on" or "off"/);
    expect(() => readConfig({ ...minimal, MOLAT_ASSETS_MAX_BYTES: "10" })).toThrowError(/MOLAT_ASSETS_MAX_BYTES/);
  });

  it("reads the unfurl limits and trusted proxies, and refuses values that make no sense", () => {
    const config = readConfig({
      ...minimal,
      MOLAT_UNFURL: "off",
      MOLAT_UNFURL_ACTOR_PER_SECOND: "5",
      MOLAT_UNFURL_ACTOR_BURST: "20",
      MOLAT_UNFURL_ADDRESS_PER_SECOND: "50",
      MOLAT_UNFURL_ADDRESS_BURST: "1000",
      MOLAT_UNFURL_MAX_CONCURRENT: "4",
      MOLAT_UNFURL_MAX_QUEUED: "0",
      MOLAT_UNFURL_MAX_RUNNING_PER_ACTOR: "2",
      MOLAT_UNFURL_MAX_IN_PROGRESS_PER_ACTOR: "8",
      MOLAT_UNFURL_MAX_IN_PROGRESS_PER_ADDRESS: "32",
      MOLAT_UNFURL_QUEUE_SECONDS: "3",
      MOLAT_UNFURL_CACHE_ENTRIES: "500",
      MOLAT_UNFURL_CACHE_BYTES: "2097152",
      MOLAT_UNFURL_CACHE_SECONDS: "0",
      MOLAT_TRUSTED_PROXIES: "2",
    });
    expect(config.unfurl).toEqual({
      isEnabled: false,
      limits: {
        actorRate: { perSecond: 5, burst: 20 },
        addressRate: { perSecond: 50, burst: 1000 },
        maxConcurrent: 4,
        maxRunningPerActor: 2,
        maxQueued: 0,
        maxInProgressPerActor: 8,
        maxInProgressPerAddress: 32,
        queueTimeoutMs: 3000,
      },
      cacheEntries: 500,
      cacheBytes: 2097152,
      cacheSeconds: 0,
    });
    expect(config.trustedProxies).toBe(2);
    expect(() => readConfig({ ...minimal, MOLAT_UNFURL: "yes" })).toThrowError(/MOLAT_UNFURL must be "on" or "off"/);
    expect(() => readConfig({ ...minimal, MOLAT_UNFURL_ACTOR_PER_SECOND: "0" })).toThrowError(/MOLAT_UNFURL_ACTOR_PER_SECOND/);
    expect(() => readConfig({ ...minimal, MOLAT_UNFURL_MAX_CONCURRENT: "0" })).toThrowError(/MOLAT_UNFURL_MAX_CONCURRENT/);
    expect(() => readConfig({ ...minimal, MOLAT_TRUSTED_PROXIES: "-1" })).toThrowError(/MOLAT_TRUSTED_PROXIES/);
    // The cache's entry count is capped low enough that its worst case fits in memory, and its bytes are capped too.
    expect(() => readConfig({ ...minimal, MOLAT_UNFURL_CACHE_ENTRIES: "1000000" })).toThrowError(/MOLAT_UNFURL_CACHE_ENTRIES/);
    expect(() => readConfig({ ...minimal, MOLAT_UNFURL_CACHE_BYTES: "1000" })).toThrowError(/MOLAT_UNFURL_CACHE_BYTES/);
    expect(() => readConfig({ ...minimal, MOLAT_UNFURL_QUEUE_SECONDS: "0" })).toThrowError(/MOLAT_UNFURL_QUEUE_SECONDS/);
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

  it("reads the restore point settings", () => {
    expect(readConfig(minimal)).toMatchObject({ restorePointIntervalMs: 3_600_000, restorePointKeepMs: 30 * 86_400_000 });
    expect(readConfig({ ...minimal, MOLAT_RESTORE_POINT_INTERVAL_MS: "600000", MOLAT_RESTORE_POINT_DAYS: "7" })).toMatchObject({
      restorePointIntervalMs: 600_000,
      restorePointKeepMs: 7 * 86_400_000,
    });
    expect(() => readConfig({ ...minimal, MOLAT_RESTORE_POINT_INTERVAL_MS: "1000" })).toThrowError(/MOLAT_RESTORE_POINT_INTERVAL_MS/);
    expect(() => readConfig({ ...minimal, MOLAT_RESTORE_POINT_DAYS: "0" })).toThrowError(/MOLAT_RESTORE_POINT_DAYS/);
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
