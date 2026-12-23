// What an author is called on screen: the name the app knows them by, else their id.
import { isAuthor, type Actor } from "@molat/engine";

/** Finds the name people know an author by; null or undefined when there is none. */
export type AuthorNames = (author: Actor) => string | null | undefined;

/** Longest author name shown; longer names end in an ellipsis. */
const MAX_NAME_LENGTH = 80;

/** What a joiner (U+200C, U+200D) can stand between: letters of scripts that use it, marks and emoji. */
const JOINED = String.raw`[\p{M}\p{Script_Extensions=Arabic}\p{Script_Extensions=Mongolian}\p{Extended_Pictographic}\p{Emoji_Modifier}]`;
/** Line breaks, control and direction characters, and joiners that join nothing. */
const UNSHOWN = new RegExp(String.raw`(?:[^\P{C}\p{Cs}\p{Co}\p{Cn}\u200c\u200d]|\s|(?<!${JOINED})[\u200c\u200d]|[\u200c\u200d](?![\p{L}\p{M}\p{Extended_Pictographic}]))+`, "gu");

function cleaned(text: string): string {
  // Cut before cleaning so the work stays linear in the cap, not in the input.
  const line = text.slice(0, MAX_NAME_LENGTH * 2).replace(UNSHOWN, " ").trim();
  const letters = Array.from(line);
  return letters.length > MAX_NAME_LENGTH ? `${letters.slice(0, MAX_NAME_LENGTH - 1).join("").trimEnd()}…` : line;
}

/** The author's name as text to show after `format`, or their id's when `names` has none or fails. */
function named(author: Actor, names: AuthorNames | null | undefined, format: (name: string) => string): string {
  let name: unknown;
  try {
    name = names?.(author);
  } catch {
    // A failing lookup must not stop the document from showing.
  }
  const known = typeof name === "string" ? cleaned(name) : "";
  return cleaned(format(known || author.id));
}

/** A short, single-line name for the author of a suggestion, with an agent's model. Null when `author` isn't one. */
export function authorName(author: unknown, names?: AuthorNames | null): string | null {
  if (!isAuthor(author)) return null;
  const { kind, model } = author;
  return named(author, names, (name) => (kind === "agent" && model ? `${name} (${model})` : name)) || null;
}

/** The same for the author of a comment: "(agent)" after an agent's name. */
export function commentAuthorName(author: Actor, names?: AuthorNames | null): string {
  return named(author, names, (name) => (author.kind === "agent" ? `${name} (agent)` : name)) || "Unknown author";
}
