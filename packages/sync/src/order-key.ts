// Fractional order keys: strings that sort with plain `<` and always leave room between two of them.
//
// A key is an integer part followed by an optional fraction. Digits are base 62 in ASCII order.
// The integer part's first character says how many digits follow: "a".."z" are 1..26 digits
// (non-negative numbers), "Z".."A" are 1..26 digits (negative numbers). So appending or
// prepending only bumps the integer, and keys grow by one character per 62× more blocks, not
// linearly. A fraction counts up the same way when blocks keep going in before the same one, as
// typed lines and pasted blocks do. It never ends in "0", so there is always a key before any key.

const digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const base = digits.length;
const zero = digits[0]!;
const top = digits[base - 1]!;
const firstKey = "a" + zero;

/** A key strictly between `before` and `after`. `null` means the start or the end of the list. */
export function keyBetween(before: string | null, after: string | null): string {
  if (before !== null) assertKey(before);
  if (after !== null) assertKey(after);
  if (before !== null && after !== null && !(before < after)) {
    throw new Error(`keyBetween: "${before}" must sort before "${after}"`);
  }
  if (before === null && after === null) return firstKey;
  if (before === null) {
    const integer = integerPart(after!);
    const fraction = after!.slice(integer.length);
    if (fraction.length > 0) return integer;
    const lower = decrement(integer);
    if (lower === null) throw new Error("keyBetween: no key sorts before the smallest integer key");
    return lower;
  }
  const integer = integerPart(before);
  const fraction = before.slice(integer.length);
  if (after === null) return increment(integer) ?? integer + above(fraction);
  if (integer === integerPart(after)) return integer + midpoint(fraction, after.slice(integer.length));
  const higher = increment(integer);
  return higher !== null && higher < after ? higher : integer + above(fraction);
}

/** `count` increasing keys strictly between `before` and `after`. */
export function keysBetween(before: string | null, after: string | null, count: number): string[] {
  const keys: string[] = [];
  let previous = before;
  for (let i = 0; i < count; i++) {
    previous = keyBetween(previous, after);
    keys.push(previous);
  }
  return keys;
}

/** Longest key made for a place (see `keyForPlace`): past it, many blocks in one gap would make each other's keys longer. */
export const longestPlaced = 40;

/**
 * A key between `key` and `after` that sorts by `place` among those made for the same gap: two people who split one
 * item at the same moment both get `key` for the new item, and their places in its text then decide the order.
 * `place` is compared number by number. Returns `key` when there is no short one.
 */
export function keyForPlace(key: string, after: string | null, place: readonly number[]): string {
  // Written like an integer part, whose first character says how long it is. The last digit is never "0".
  const suffix = place.map(counter).join("") + digits[base >> 1]!;
  let start = key;
  // The same for every place, so not one that `after` goes on from: some places would fit before it, and others not.
  while (after?.startsWith(start) && start.length <= longestPlaced) start = keyBetween(start, after);
  const placed = start + suffix;
  if (placed.length <= longestPlaced && !after?.startsWith(start)) return placed;
  return key;
}

/** The gap, and the line and offset in it, that a key was made for with `keyForPlace` or `keyInGap`; null for any other key. */
export function placeIn(key: string): { readonly gap: string; readonly place: readonly [line: number, offset: number] } | null {
  if (key.length > longestPlaced || !isOrderKey(key)) return null;
  let found: ReturnType<typeof placeIn> = null;
  for (let start = 2; start < key.length; start++) {
    const line = counterAt(key, start);
    const offset = line && counterAt(key, line.end);
    if (!offset || !isOrderKey(key.slice(0, start))) continue;
    const read = { gap: key.slice(0, start), place: [line!.value, offset.value] } as const;
    // A gap's own key can end like a place does. The first key for a place has only the middle digit after it.
    if (key.slice(offset.end) === digits[base >> 1]) return read;
    found ??= read;
  }
  return found;
}

/** A key between `before` and `after` for another place in a gap that `placeIn` gave, or null when they leave no room for it. */
export function keyInGap(gap: string, place: readonly [line: number, offset: number], before: string, after: string | null): string | null {
  const start = gap + place.map(counter).join("");
  const [lowest, middle, highest] = [start + digits[1]!, start + digits[base >> 1]!, start + top];
  if (before < middle && (after === null || middle < after)) return middle;
  if (before >= highest || (after !== null && after <= lowest)) return null;
  // There is one for the same place already.
  return keyBetween(before > lowest ? before : lowest, after !== null && after < highest ? after : highest);
}

function counterAt(key: string, start: number): { readonly value: number; readonly end: number } | null {
  const length = key.charCodeAt(start) - "a".charCodeAt(0) + 1;
  const end = start + 1 + length;
  if (!(length > 0 && end < key.length)) return null;
  let value = 0;
  for (let i = start + 1; i < end; i++) value = value * base + digits.indexOf(key[i]!);
  return Number.isSafeInteger(value) ? { value, end } : null;
}

/** A whole number as digits that sort as the number does. */
function counter(value: number): string {
  let written = "";
  for (let rest = value; rest > 0 || written === ""; rest = Math.floor(rest / base)) written = digits[rest % base]! + written;
  return String.fromCharCode("a".charCodeAt(0) + written.length - 1) + written;
}

/** Whether `key` is a well-formed order key. */
export function isOrderKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length === 0) return false;
  const length = integerLength(key[0]!);
  if (length === undefined || key.length < length) return false;
  for (const char of key.slice(1)) if (!digits.includes(char)) return false;
  return !(key.length > length && key.endsWith(zero));
}

function assertKey(key: string): void {
  if (!isOrderKey(key)) throw new Error(`keyBetween: "${key}" is not an order key`);
}

/** Length of the integer part (head + digits) that starts with `head`. */
function integerLength(head: string): number | undefined {
  if (head >= "a" && head <= "z") return head.charCodeAt(0) - "a".charCodeAt(0) + 2;
  if (head >= "A" && head <= "Z") return "Z".charCodeAt(0) - head.charCodeAt(0) + 2;
  return undefined;
}

function integerPart(key: string): string {
  return key.slice(0, integerLength(key[0]!)!);
}

/** The next integer, or null after the largest one. */
function increment(integer: string): string | null {
  const head = integer[0]!;
  const body = integer.slice(1).split("");
  let i = body.length - 1;
  while (i >= 0 && body[i] === top) body[i--] = zero;
  if (i >= 0) {
    body[i] = digits[digits.indexOf(body[i]!) + 1]!;
    return head + body.join("");
  }
  // Every digit overflowed: move to the next head.
  if (head === "Z") return firstKey;
  if (head === "z") return null;
  const next = String.fromCharCode(head.charCodeAt(0) + 1);
  const length = integerLength(next)! - 1;
  return next + zero.repeat(length);
}

/** The previous integer, or null before the smallest one. */
function decrement(integer: string): string | null {
  const head = integer[0]!;
  const body = integer.slice(1).split("");
  let i = body.length - 1;
  while (i >= 0 && body[i] === zero) body[i--] = top;
  if (i >= 0) {
    body[i] = digits[digits.indexOf(body[i]!) - 1]!;
    return head + body.join("");
  }
  if (head === "a") return "Z" + top;
  if (head === "A") return null;
  const previous = String.fromCharCode(head.charCodeAt(0) - 1);
  const length = integerLength(previous)! - 1;
  return previous + top.repeat(length);
}

/** A fraction strictly between `low` and `high` (`null` = no upper bound). Neither ends in "0". */
function midpoint(low: string, high: string | null): string {
  if (high !== null) {
    // Shared prefix (a shorter `low` is padded with the lowest digit).
    let shared = 0;
    while ((low[shared] ?? zero) === high[shared]) shared++;
    if (shared > 0) return high.slice(0, shared) + midpoint(low.slice(shared), high.slice(shared));
  }
  const lowDigit = low.length > 0 ? digits.indexOf(low[0]!) : 0;
  const highDigit = high !== null ? digits.indexOf(high[0]!) : base;
  if (highDigit - lowDigit > 1) return digits[Math.round((lowDigit + highDigit) / 2)]!;
  // Adjacent first digits: a longer `high` cut to its first digit already fits.
  if (high !== null && high.length > 1) return high.slice(0, 1);
  return digits[lowDigit]! + above(low.slice(1));
}

/**
 * A short fraction above `low`, however often it is asked for one above its last answer: the middle
 * digit first, then a counter written like an integer part ("a1", "a2", … "b01", …).
 */
function above(low: string): string {
  if (low.length === 0) return digits[base >> 1]!;
  const head = low[0]!;
  if (head < "a") return "a1";
  const length = integerLength(head)!;
  if (low.length >= length) {
    let next = increment(low.slice(0, length));
    if (next?.endsWith(zero)) next = increment(next);
    if (next !== null) return next;
  }
  // Not a counter: the next digit, or one level deeper after the last one.
  return head === top ? top + above(low.slice(1)) : digits[digits.indexOf(head) + 1]!;
}
