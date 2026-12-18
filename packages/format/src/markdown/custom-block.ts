// Custom blocks as one line of Markdown. A block's `toMarkdown` writes the line and its `fromMarkdown` reads it
// back; the writer keeps the line only when it reads back as the same block, else it uses the fallback syntax.
import type { Attrs, Block, BlockDefinition } from "@molat/engine";
import { hasAttrs, stableJson } from "../inline.ts";
import { isJson } from "../draft.ts";
import { own } from "../own.ts";

/** The longest line offered to a custom block, in characters. The writer never writes a longer one. */
export const maxCustomBlockLine = 4096;

/** Whether a line can be read as this block: an atom block with a `fromMarkdown`. */
export function canReadLine(definition: BlockDefinition): boolean {
  return definition.spec.kind === "atom" && definition.fromMarkdown !== undefined;
}

/** Whether a block can be written as a line: it can be read as one, and has a `toMarkdown`. */
export function canWriteLine(definition: BlockDefinition): boolean {
  return canReadLine(definition) && definition.toMarkdown !== undefined;
}

/**
 * The attrs a block reads `line` as, or null when it isn't that block. A throw, a result that isn't a plain JSON
 * object, or a line over the limit counts as "not this block", so a buggy definition can't break a read.
 */
export function readBlockLine(definition: BlockDefinition, line: string): Attrs | null {
  if (!definition.fromMarkdown || line === "" || line.length > maxCustomBlockLine) return null;
  try {
    const attrs: unknown = definition.fromMarkdown(line);
    if (typeof attrs !== "object" || attrs === null || Array.isArray(attrs) || !isJson(attrs)) return null;
    // Own entries only, into a fresh object: nothing is inherited from what the definition returned.
    return Object.fromEntries(Object.entries(attrs)) as Attrs;
  } catch {
    return null;
  }
}

/**
 * The line a block is written as, or null when it has no line form that reads back as the same block:
 * the definition's `toMarkdown` must give one line that its own `fromMarkdown` reads as the block's attrs.
 */
export function blockLine(definition: BlockDefinition, block: Block): string | null {
  if (!canWriteLine(definition) || block.content || block.children || hasAttrs(block.extra)) return null;
  let line: unknown;
  try {
    line = definition.toMarkdown!(block);
  } catch {
    return null;
  }
  if (typeof line !== "string" || line === "" || line.length > maxCustomBlockLine || line !== line.trim() || /[\r\n\u2028\u2029]/.test(line) || line.includes("<!--")) return null;
  const attrs = readBlockLine(definition, line);
  if (!attrs || stableJson(withoutDefaults(definition, attrs)) !== stableJson(withoutDefaults(definition, block.attrs ?? {}))) return null;
  return line;
}

/** The attrs without the ones that equal their declared default: a document doesn't store those. */
function withoutDefaults(definition: BlockDefinition, attrs: Attrs): Attrs {
  return Object.fromEntries(Object.entries(attrs).filter(([name, value]) => {
    const spec = own(definition.spec.attrs, name);
    return !(spec && "default" in spec && stableJson(spec.default) === stableJson(value));
  })) as Attrs;
}

/**
 * A paragraph's one written line, changed so no custom block reads it as itself: a leading ASCII punctuation
 * character backslash-escaped, any other first character as a numeric character reference. The line itself when
 * no block takes it; null when a block still takes the changed line. The caller checks that the changed line
 * reads back as the same inline content.
 */
export function lineForText(definitions: Iterable<BlockDefinition>, line: string): string | null {
  const readers = [...definitions].filter(canReadLine);
  const isTaken = (text: string): boolean => readers.some((definition) => readBlockLine(definition, text) !== null);
  if (readers.length === 0 || line.length > maxCustomBlockLine || !isTaken(line)) return line;
  // A backslash escape stands for the character after it: that one becomes the reference.
  const isEscape = /^\\[!-/:-@[-`{-~]/.test(line);
  const first = String.fromCodePoint(line.codePointAt(isEscape ? 1 : 0)!);
  const rest = line.slice((isEscape ? 1 : 0) + first.length);
  const changed = !isEscape && /^[!-/:-@[-`{-~]$/.test(first) && first !== "\\" ? `\\${first}${rest}` : `&#${first.codePointAt(0)};${rest}`;
  return isTaken(changed) ? null : changed;
}
