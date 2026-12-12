/** The part of a text block that changed between two versions of its text. */
export interface TextChange {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

/**
 * The single replacement that turns `before` into `after`, or null if equal. `caret` (where the
 * edit ended in `after`, if known) settles ambiguous cases like typing "a" next to "a".
 */
export function diffText(before: string, after: string, caret?: number): TextChange | null {
  if (before === after) return null;
  let prefix = 0;
  const max = Math.min(before.length, after.length);
  while (prefix < max && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
  // The edit ends at the caret, so it can't start later than the caret minus what it added.
  if (caret !== undefined) prefix = Math.min(prefix, Math.max(0, caret - Math.max(0, after.length - before.length)));
  let suffix = 0;
  while (
    suffix < max - prefix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) suffix++;
  // Don't split a surrogate pair.
  if (prefix > 0 && isHighSurrogate(after.charCodeAt(prefix - 1))) prefix--;
  if (suffix > 0 && isLowSurrogate(after.charCodeAt(after.length - suffix))) suffix--;
  return { from: prefix, to: before.length - suffix, text: after.slice(prefix, after.length - suffix) };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Moves `change` (made against some text) past `other` (made against the same text), or null when
 * they overlap. Used when the document changed under an IME composition.
 */
export function rebaseChange(change: TextChange, other: TextChange | null): TextChange | null {
  if (!other) return change;
  const shift = other.text.length - (other.to - other.from);
  if (other.to <= change.from) return { ...change, from: change.from + shift, to: change.to + shift };
  if (other.from >= change.to) return change;
  return null;
}
