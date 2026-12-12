import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedKeyStore, KeyStoreError, maskKey, MemoryKeyRecordStorage } from "../src/index.ts";

const masterKey = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i * 7 + 1)));
const otherMasterKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
const apiKey = "sk-ant-api03-SECRETSECRETSECRET-wxyz";
const ref = { workspaceId: "ws_1", provider: "anthropic" };

describe("EncryptedKeyStore", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("stores a key encrypted and reveals it only through reveal()", async () => {
    const storage = new MemoryKeyRecordStorage();
    const store = new EncryptedKeyStore({ storage, masterKey, now: () => new Date("2026-12-12T00:00:00Z") });

    const stored = await store.put(ref, apiKey);
    expect(stored).toEqual({ ...ref, maskedKey: "••••wxyz", updatedAt: "2026-12-12T00:00:00.000Z" });
    expect(JSON.stringify(stored)).not.toContain("SECRET");

    const record = await storage.read(ref);
    expect(record?.version).toBe(1);
    expect(JSON.stringify(record)).not.toContain("SECRET");
    expect(atob(record!.iv)).toHaveLength(12);

    expect(await store.reveal(ref)).toBe(apiKey);
    expect(await store.describe(ref)).toEqual(stored);
    expect(await store.list("ws_1")).toEqual([stored]);
    expect(await store.list("ws_2")).toEqual([]);
  });

  it("uses a fresh IV each time, so the same key encrypts differently", async () => {
    const storage = new MemoryKeyRecordStorage();
    const store = new EncryptedKeyStore({ storage, masterKey });
    await store.put(ref, apiKey);
    const first = await storage.read(ref);
    await store.put(ref, apiKey);
    const second = await storage.read(ref);
    expect(second?.iv).not.toBe(first?.iv);
    expect(second?.ciphertext).not.toBe(first?.ciphertext);
  });

  it("reads the master key from MOLAT_KEY_ENCRYPTION_KEY", async () => {
    vi.stubEnv("MOLAT_KEY_ENCRYPTION_KEY", masterKey);
    const store = new EncryptedKeyStore({ storage: new MemoryKeyRecordStorage() });
    await store.put(ref, apiKey);
    expect(await store.reveal(ref)).toBe(apiKey);
  });

  it("falls back to the env var when masterKey is passed as undefined", async () => {
    vi.stubEnv("MOLAT_KEY_ENCRYPTION_KEY", masterKey);
    const store = new EncryptedKeyStore({ storage: new MemoryKeyRecordStorage(), masterKey: undefined });
    await store.put(ref, apiKey);
    expect(await store.reveal(ref)).toBe(apiKey);
  });

  it("refuses to store or reveal keys when the master key is missing, with a fix", async () => {
    vi.stubEnv("MOLAT_KEY_ENCRYPTION_KEY", "");
    const storage = new MemoryKeyRecordStorage();
    const store = new EncryptedKeyStore({ storage });
    const error = await store.put(ref, apiKey).catch((e) => e);
    expect(error).toBeInstanceOf(KeyStoreError);
    expect(error.code).toBe("master_key_missing");
    expect(error.fix).toContain("openssl rand -base64 32");
    expect(await storage.list("ws_1")).toEqual([]);

    await new EncryptedKeyStore({ storage, masterKey }).put(ref, apiKey);
    expect((await store.reveal(ref).catch((e) => e)).code).toBe("master_key_missing");
    // Listing and deleting still work, since they never need the plaintext.
    expect(await store.list("ws_1")).toHaveLength(1);
    await store.delete(ref);
    expect(await store.describe(ref)).toBeUndefined();
  });

  it("rejects a master key that is not 32 bytes", async () => {
    const store = new EncryptedKeyStore({ storage: new MemoryKeyRecordStorage(), masterKey: btoa("too short") });
    const error = await store.put(ref, apiKey).catch((e) => e);
    expect(error.code).toBe("master_key_invalid");
    expect((await new EncryptedKeyStore({ storage: new MemoryKeyRecordStorage(), masterKey: "not base64!!" }).put(ref, apiKey).catch((e) => e)).code).toBe("master_key_invalid");
  });

  it("will not decrypt under another master key", async () => {
    const storage = new MemoryKeyRecordStorage();
    await new EncryptedKeyStore({ storage, masterKey }).put(ref, apiKey);
    const error = await new EncryptedKeyStore({ storage, masterKey: otherMasterKey }).reveal(ref).catch((e) => e);
    expect(error).toBeInstanceOf(KeyStoreError);
    expect(error.code).toBe("key_unreadable");
  });

  it("will not decrypt a record copied to another workspace", async () => {
    const storage = new MemoryKeyRecordStorage();
    const store = new EncryptedKeyStore({ storage, masterKey });
    await store.put(ref, apiKey);
    const other = { workspaceId: "ws_2", provider: "anthropic" };
    await storage.write(other, (await storage.read(ref))!);
    expect((await store.reveal(other).catch((e) => e)).code).toBe("key_unreadable");
  });

  it("will not decrypt a tampered record", async () => {
    const storage = new MemoryKeyRecordStorage();
    const store = new EncryptedKeyStore({ storage, masterKey });
    await store.put(ref, apiKey);
    const record = (await storage.read(ref))!;
    const bytes = Uint8Array.from(atob(record.ciphertext), (c) => c.charCodeAt(0));
    bytes[0]! ^= 1;
    await storage.write(ref, { ...record, ciphertext: btoa(String.fromCharCode(...bytes)) });
    expect((await store.reveal(ref).catch((e) => e)).code).toBe("key_unreadable");
  });

  it("rejects an empty key and returns undefined for a missing one", async () => {
    const store = new EncryptedKeyStore({ storage: new MemoryKeyRecordStorage(), masterKey });
    expect((await store.put(ref, "").catch((e) => e)).code).toBe("key_empty");
    expect(await store.reveal(ref)).toBeUndefined();
  });
});

describe("maskKey", () => {
  it("shows only the last four characters, and nothing of short keys", () => {
    expect(maskKey("sk-1234567890abcd")).toBe("••••abcd");
    expect(maskKey("short-key")).toBe("••••");
  });
});
