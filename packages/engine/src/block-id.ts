import type { BlockId } from "./model.ts";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const ID_LENGTH = 8;

interface RandomSource {
  getRandomValues(array: Uint8Array): Uint8Array;
}

const random: RandomSource | undefined = (globalThis as { crypto?: RandomSource }).crypto;

function randomId(): string {
  const bytes = new Uint8Array(ID_LENGTH);
  if (random) random.getRandomValues(bytes);
  else for (let i = 0; i < ID_LENGTH; i++) bytes[i] = Math.floor(Math.random() * 256);
  let id = "";
  // 252 = 7 * 36: dropping larger bytes keeps every character equally likely.
  for (const byte of bytes) id += ALPHABET[byte < 252 ? byte % 36 : Math.floor(Math.random() * 36)];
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
