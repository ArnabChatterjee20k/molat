// Backslash escapes and character references as CommonMark reads them (spec §2.4, §2.5, §6.2).
import { namedReferenceList } from "./named-references.ts";

let namedReferences: Map<string, string> | undefined;

/** The text a named reference stands for (`amp` → `&`), or undefined when HTML has no such name. */
function namedReference(name: string): string | undefined {
  if (!namedReferences) {
    namedReferences = new Map();
    for (const entry of namedReferenceList.split(",")) {
      const colon = entry.indexOf(":");
      const codePoints = entry.slice(colon + 1).split(".").map((code) => parseInt(code, 36));
      namedReferences.set(entry.slice(0, colon), String.fromCodePoint(...codePoints));
    }
  }
  return namedReferences.get(name);
}

/** Whether `code` is an ASCII punctuation character, the ones a backslash escapes. */
export function isAsciiPunctuation(code: number): boolean {
  return (code >= 33 && code <= 47) || (code >= 58 && code <= 64) || (code >= 91 && code <= 96) || (code >= 123 && code <= 126);
}

const isAsciiAlphanumeric = (code: number): boolean => (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
const isDigit = (code: number): boolean => code >= 48 && code <= 57;
const isHexDigit = (code: number): boolean => isDigit(code) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);

/** The longest name a named reference has (`CounterClockwiseContourIntegral`). */
const maxNameLength = 31;

/**
 * The character reference that starts at `text[at]` (an `&`): the text it stands for and where it
 * ends, or null when none starts there. Reads at most 33 characters.
 */
export function readCharacterReference(text: string, at: number): { value: string; end: number } | null {
  let i = at + 1;
  if (text.charCodeAt(i) === 35 /* # */) {
    i++;
    const isHex = text.charCodeAt(i) === 120 || text.charCodeAt(i) === 88;
    if (isHex) i++;
    const start = i;
    const maxDigits = isHex ? 6 : 7;
    while (i - start < maxDigits && (isHex ? isHexDigit(text.charCodeAt(i)) : isDigit(text.charCodeAt(i)))) i++;
    if (i === start || text.charCodeAt(i) !== 59 /* ; */) return null;
    const code = parseInt(text.slice(start, i), isHex ? 16 : 10);
    const isValid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return { value: isValid ? String.fromCodePoint(code) : "\uFFFD", end: i + 1 };
  }
  const start = i;
  while (i - start <= maxNameLength && isAsciiAlphanumeric(text.charCodeAt(i))) i++;
  if (i === start || i - start > maxNameLength || text.charCodeAt(i) !== 59) return null;
  const value = namedReference(text.slice(start, i));
  return value === undefined ? null : { value, end: i + 1 };
}

/** `text` with backslash escapes and character references read: for link destinations, titles and info strings. */
export function unescapeString(text: string): string {
  if (!text.includes("\\") && !text.includes("&")) return text;
  let out = "";
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 92 /* \ */ && isAsciiPunctuation(text.charCodeAt(i + 1))) {
      out += text.slice(from, i);
      from = i + 1;
      i++;
    } else if (code === 38 /* & */) {
      const reference = readCharacterReference(text, i);
      if (reference) {
        out += text.slice(from, i) + reference.value;
        from = reference.end;
        i = reference.end - 1;
      }
    }
  }
  return out + text.slice(from);
}
