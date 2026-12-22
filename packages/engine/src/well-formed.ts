// A character outside the basic plane, such as an emoji, takes two UTF-16 units: a surrogate pair.
// Half a pair means nothing on its own and can't be written as UTF-8, so Yjs and every file format turn
// it into U+FFFD. The engine does the same, so its text always equals what is stored.
// Characters made of several code points (flags, families, skin tones, accents) may be edited part by
// part: each part is valid text, and which parts go together changes between Unicode versions.

const anySurrogate = /[\uD800-\uDFFF]/;
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** `text` with U+FFFD for each half of a surrogate pair that has no other half. The length stays the same. */
export function wellFormed(text: string): string {
  return anySurrogate.test(text) ? text.replace(loneSurrogate, "\uFFFD") : text;
}

export function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

export function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/** Whether `offset` is between the two halves of a pair in `text`. */
export function isInsidePair(text: string, offset: number): boolean {
  return offset > 0 && offset < text.length && isHighSurrogate(text.charCodeAt(offset - 1)) && isLowSurrogate(text.charCodeAt(offset));
}
