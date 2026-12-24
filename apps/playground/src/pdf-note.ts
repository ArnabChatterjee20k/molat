/** The most characters the note names. */
const maxNamed = 8;

/** What to say with a PDF that has a "?" for each of these characters; "" when there are none. */
export function missingCharactersNote(characters: readonly string[], instead: string): string {
  if (characters.length === 0) return "";
  // An accent on its own would sit on what is before it.
  const named = characters.slice(0, maxNamed).map((character) => (/\p{M}/u.test(character) ? `◌${character}` : character));
  if (characters.length > maxNamed) named.push("…");
  return ` The PDF can't show ${characters.length === 1 ? "a character" : "some characters"} (${named.join(" ")}). Download as ${instead} to keep ${characters.length === 1 ? "it" : "them"}.`;
}
