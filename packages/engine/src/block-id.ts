import type { BlockId } from "./model.ts";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const ID_LENGTH = 8;

interface RandomSource {
  getRandomValues(array: Uint8Array): Uint8Array;
}

const random: RandomSource | undefined = (globalThis as { crypto?: RandomSource }).crypto;

// The random source is asked for the bytes of 256 ids at once: a call per id was more than half the time of suggesting many lines.
const bytes = new Uint8Array(256 * ID_LENGTH);
let used = bytes.length;

/** Makes the next id ask the random source again: for tests that put one of their own in its place. */
export function dropUnusedBytes(): void {
  used = bytes.length;
}

function randomId(): string {
  if (used === bytes.length) {
    if (random) random.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    used = 0;
  }
  let id = "";
  for (const end = used + ID_LENGTH; used < end; used++) {
    const byte = bytes[used]!;
    // 252 = 7 * 36: dropping larger bytes keeps every character equally likely.
    id += ALPHABET[byte < 252 ? byte % 36 : Math.floor(Math.random() * 36)];
  }
  return id;
}

/**
 * A new random block id: 8 characters of [0-9a-z] (about 2.8e12 values).
 * Pass `isTaken` to rule out ids already in use; it retries until it finds a free one.
 */
export function createBlockId(isTaken?: (id: BlockId) => boolean): BlockId {
  for (;;) {
    const id = randomId();
    if (!isTaken || !isTaken(id)) return id;
  }
}
