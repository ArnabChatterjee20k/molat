// Cursors are state vectors: for each Yjs client, how many of its clocks the holder has.
import * as Y from "yjs";

/** One clock per Yjs client id. */
export type StateVector = Map<number, number>;

const version = "sv1";
/** Longest cursor read; a state vector of tens of thousands of clients fits well under it. */
export const maxCursorLength = 256 * 1024;

/** `sv1.<documentId>.<state vector, base64url>`. The document id makes a cursor useless for another document. */
export function encodeCursor(documentId: string, stateVector: StateVector): string {
  return `${version}.${documentId}.${toBase64Url(Y.encodeStateVector(stateVector))}`;
}

/** The state vector in `cursor`, or null when it isn't a cursor for `documentId`. */
export function decodeCursor(cursor: unknown, documentId: string): StateVector | null {
  if (typeof cursor !== "string" || cursor.length > maxCursorLength) return null;
  const parts = cursor.split(".");
  if (parts.length !== 3 || parts[0] !== version || parts[1] !== documentId) return null;
  const bytes = fromBase64Url(parts[2]!);
  if (!bytes) return null;
  try {
    const decoded = Y.decodeStateVector(bytes);
    for (const [client, clock] of decoded) if (!Number.isSafeInteger(client) || !Number.isSafeInteger(clock) || clock < 0) return null;
    // A re-encode must give the same bytes, so trailing garbage or a truncated vector is refused.
    if (toBase64Url(Y.encodeStateVector(decoded)) !== parts[2]) return null;
    return decoded;
  } catch {
    return null;
  }
}

/** The per-client maximum of two state vectors. */
export function mergeStateVectors(a: StateVector, b: ReadonlyMap<number, number>): StateVector {
  const merged = new Map(a);
  for (const [client, clock] of b) if (clock > (merged.get(client) ?? 0)) merged.set(client, clock);
  return merged;
}

/**
 * How far `update` takes each client, counting only clocks that follow on without a gap from `from`. Structs after a
 * gap (ones the server holds as pending, waiting for an earlier update) aren't counted, so a cursor built from this
 * never covers a clock its holder lacks. Linear in the update.
 */
export function reachedClocks(update: Uint8Array, from: ReadonlyMap<number, number>): StateVector {
  const reached = new Map<number, number>();
  const blocked = new Set<number>();
  for (const struct of Y.decodeUpdate(update).structs) {
    const { client, clock } = struct.id;
    if (blocked.has(client)) continue;
    const end = reached.get(client) ?? from.get(client) ?? 0;
    if (struct instanceof Y.Skip || clock > end) {
      blocked.add(client);
      continue;
    }
    reached.set(client, Math.max(end, clock + struct.length));
  }
  return reached;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}
