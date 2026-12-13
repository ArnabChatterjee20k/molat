/** Bytes as kept in IndexedDB: plaintext when `iv` is null, AES-GCM ciphertext otherwise. */
export interface StoredBytes {
  iv: Uint8Array | null;
  bytes: Uint8Array;
}

const ivLength = 12;
const keyCheckText = "molat-offline key check";

/** Encrypts when a key is given. The document id is bound in as associated data. */
export async function seal(plain: Uint8Array, key: CryptoKey | null, documentId: string): Promise<StoredBytes> {
  if (!key) return { iv: null, bytes: plain };
  const iv = crypto.getRandomValues(new Uint8Array(ivLength));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: associatedData(documentId) }, key, ownBuffer(plain));
  return { iv, bytes: new Uint8Array(sealed) };
}

/** Decrypts what `seal` wrote. Throws when the key is wrong, missing, or the bytes were changed. */
export async function open(stored: StoredBytes, key: CryptoKey | null, documentId: string): Promise<Uint8Array> {
  if (stored.iv === null) {
    if (key) throw new Error("stored bytes are not encrypted");
    return stored.bytes;
  }
  if (!key) throw new Error("stored bytes are encrypted and no key was given");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: ownBuffer(stored.iv), additionalData: associatedData(documentId) },
    key,
    ownBuffer(stored.bytes),
  );
  return new Uint8Array(plain);
}

/** A known value sealed with the key, so a wrong key is caught before anything new is written with it. */
export function sealKeyCheck(key: CryptoKey, documentId: string): Promise<StoredBytes> {
  return seal(new TextEncoder().encode(keyCheckText), key, documentId);
}

export async function isKeyCheckValid(check: StoredBytes, key: CryptoKey, documentId: string): Promise<boolean> {
  try {
    return new TextDecoder().decode(await open(check, key, documentId)) === keyCheckText;
  } catch {
    return false;
  }
}

/** WebCrypto takes views over a plain ArrayBuffer only. */
function ownBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);
}

function associatedData(documentId: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`molat-offline/1/${documentId}`);
}
