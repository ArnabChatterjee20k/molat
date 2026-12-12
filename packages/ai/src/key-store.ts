// Bring-your-own-key storage: provider API keys per workspace, encrypted with AES-256-GCM.
// Uses WebCrypto, so it runs the same in Node, Bun, Deno and workers.

import { KeyStoreError } from "./errors.ts";

export const masterKeyEnvVar = "MOLAT_KEY_ENCRYPTION_KEY";

/** Which key: one per provider per workspace. */
export type KeyRef = { workspaceId: string; provider: string };

/** What callers may see about a stored key. Never contains the key itself. */
export type StoredKey = KeyRef & { maskedKey: string; updatedAt: string };

export interface KeyStore {
  put(ref: KeyRef, apiKey: string): Promise<StoredKey>;
  describe(ref: KeyRef): Promise<StoredKey | undefined>;
  list(workspaceId: string): Promise<StoredKey[]>;
  delete(ref: KeyRef): Promise<void>;
  /** The plaintext key, for building a provider on the server. Never send it to a client or a log. */
  reveal(ref: KeyRef): Promise<string | undefined>;
}

/** An encrypted key at rest. Safe to persist anywhere; useless without the master key. */
export type EncryptedKeyRecord = {
  version: 1;
  /** base64, 12 bytes */
  iv: string;
  /** base64 AES-GCM output (ciphertext and tag), bound to the workspace and provider. */
  ciphertext: string;
  maskedKey: string;
  updatedAt: string;
};

/** Where encrypted records live: memory in tests, Postgres in molat-server. */
export interface KeyRecordStorage {
  read(ref: KeyRef): Promise<EncryptedKeyRecord | undefined>;
  write(ref: KeyRef, record: EncryptedKeyRecord): Promise<void>;
  remove(ref: KeyRef): Promise<void>;
  list(workspaceId: string): Promise<Array<{ ref: KeyRef; record: EncryptedKeyRecord }>>;
}

export class MemoryKeyRecordStorage implements KeyRecordStorage {
  readonly #records = new Map<string, { ref: KeyRef; record: EncryptedKeyRecord }>();

  async read(ref: KeyRef) {
    return this.#records.get(slot(ref))?.record;
  }
  async write(ref: KeyRef, record: EncryptedKeyRecord) {
    this.#records.set(slot(ref), { ref: { ...ref }, record });
  }
  async remove(ref: KeyRef) {
    this.#records.delete(slot(ref));
  }
  async list(workspaceId: string) {
    return [...this.#records.values()].filter((entry) => entry.ref.workspaceId === workspaceId);
  }
}

function slot(ref: KeyRef): string {
  return JSON.stringify([ref.workspaceId, ref.provider]);
}

/** Shows only the last four characters, and nothing of keys too short to hide. */
export function maskKey(apiKey: string): string {
  return apiKey.length >= 12 ? `••••${apiKey.slice(-4)}` : "••••";
}

export type EncryptedKeyStoreOptions = {
  storage: KeyRecordStorage;
  /** base64 of 32 random bytes. Defaults to `process.env.MOLAT_KEY_ENCRYPTION_KEY`. */
  masterKey?: string | undefined;
  now?: () => Date;
};

/**
 * Encrypts keys with AES-256-GCM under the master key. Without a master key it still lists,
 * describes and deletes, but refuses to store or reveal a key.
 */
export class EncryptedKeyStore implements KeyStore {
  readonly #storage: KeyRecordStorage;
  readonly #masterKey: string | undefined;
  readonly #now: () => Date;
  #cryptoKey: Promise<CryptoKey> | undefined;

  constructor(options: EncryptedKeyStoreOptions) {
    this.#storage = options.storage;
    this.#masterKey = "masterKey" in options ? options.masterKey : readEnv(masterKeyEnvVar);
    this.#now = options.now ?? (() => new Date());
  }

  async put(ref: KeyRef, apiKey: string): Promise<StoredKey> {
    if (!apiKey) throw new KeyStoreError("key_empty", "The API key is empty.");
    const key = await this.#key();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: associatedData(ref) },
      key,
      new TextEncoder().encode(apiKey),
    );
    const record: EncryptedKeyRecord = {
      version: 1,
      iv: toBase64(iv),
      ciphertext: toBase64(new Uint8Array(ciphertext)),
      maskedKey: maskKey(apiKey),
      updatedAt: this.#now().toISOString(),
    };
    await this.#storage.write(ref, record);
    return storedKey(ref, record);
  }

  async describe(ref: KeyRef): Promise<StoredKey | undefined> {
    const record = await this.#storage.read(ref);
    return record && storedKey(ref, record);
  }

  async list(workspaceId: string): Promise<StoredKey[]> {
    return (await this.#storage.list(workspaceId)).map(({ ref, record }) => storedKey(ref, record));
  }

  async delete(ref: KeyRef): Promise<void> {
    await this.#storage.remove(ref);
  }

  async reveal(ref: KeyRef): Promise<string | undefined> {
    const record = await this.#storage.read(ref);
    if (!record) return undefined;
    const key = await this.#key();
    try {
      const plaintext = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64(record.iv), additionalData: associatedData(ref) },
        key,
        fromBase64(record.ciphertext),
      );
      return new TextDecoder().decode(plaintext);
    } catch {
      throw new KeyStoreError("key_unreadable", `The stored ${ref.provider} key for this workspace could not be decrypted.`);
    }
  }

  #key(): Promise<CryptoKey> {
    if (!this.#masterKey) {
      return Promise.reject(new KeyStoreError("master_key_missing", `${masterKeyEnvVar} is not set, so API keys cannot be stored or read.`));
    }
    this.#cryptoKey ??= importMasterKey(this.#masterKey);
    return this.#cryptoKey;
  }
}

async function importMasterKey(masterKey: string): Promise<CryptoKey> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = fromBase64(masterKey.trim());
  } catch {
    throw new KeyStoreError("master_key_invalid", `${masterKeyEnvVar} is not valid base64.`);
  }
  if (bytes.length !== 32) {
    throw new KeyStoreError("master_key_invalid", `${masterKeyEnvVar} decodes to ${bytes.length} bytes; it must be 32.`);
  }
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

function storedKey(ref: KeyRef, record: EncryptedKeyRecord): StoredKey {
  return { workspaceId: ref.workspaceId, provider: ref.provider, maskedKey: record.maskedKey, updatedAt: record.updatedAt };
}

/** Binds a ciphertext to its slot, so a record copied to another workspace or provider will not decrypt. */
function associatedData(ref: KeyRef): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`molat-key:v1:${slot(ref)}`);
}

function readEnv(name: string): string | undefined {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
  return value || undefined;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
