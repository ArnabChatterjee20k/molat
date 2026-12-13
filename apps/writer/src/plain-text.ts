// What counts as plain text from an untrusted source (a model answer or a skill file). No DOM.

/** True for a control character, U+FFFC (the object-replacement mark an atom uses), or a lone surrogate. Line breaks and tabs pass when `allowLayout` is set. */
export function hasUnsafeCharacter(text: string, allowLayout = false): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0xfffc || code === 0x7f) return true;
    if (code < 0x20) {
      if (allowLayout && (code === 0x0a || code === 0x09)) continue;
      return true;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

/** A non-empty (unless `allowEmpty`) string of at most `maxChars` without unsafe characters or line breaks. */
export function isPlainText(value: unknown, maxChars: number, allowEmpty = false): value is string {
  return typeof value === "string" && (allowEmpty || value.length > 0) && value.length <= maxChars && !hasUnsafeCharacter(value);
}

/**
 * Cleans a model answer that arrives in pieces: a run of line breaks and tabs becomes one space, other control characters,
 * U+FFFC and lone surrogates are dropped. A high surrogate at the end of a piece waits for the next piece.
 */
export function createPieceCleaner(): { clean(piece: string): string } {
  let heldHigh = "";
  let isAfterBreak = false;
  return {
    clean(piece) {
      const text = heldHigh + piece;
      heldHigh = "";
      let out = "";
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code === 0x0a || code === 0x0d || code === 0x09) {
          if (!isAfterBreak) out += " ";
          isAfterBreak = true;
          continue;
        }
        isAfterBreak = false;
        if (code < 0x20 || code === 0x7f || code === 0xfffc) continue;
        else if (code >= 0xd800 && code <= 0xdbff) {
          if (i === text.length - 1) heldHigh = text[i]!;
          else {
            const next = text.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
              out += text[i]! + text[i + 1]!;
              i++;
            }
          }
        } else if (code >= 0xdc00 && code <= 0xdfff) continue;
        else out += text[i]!;
      }
      return out;
    },
  };
}

/** The first `maxUnits` UTF-16 units of `text`, without a surrogate pair cut in half. */
export function truncateUnits(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  const cut = text.slice(0, maxUnits);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** A character class for whitespace and the zero-width characters that render as nothing (U+200B to U+200D, U+2060, U+FEFF). A fence pattern uses it so `<\u200B/tag` cannot slip past. */
export const gapCharacters = "[\\s\\u200B-\\u200D\\u2060\\uFEFF]";
