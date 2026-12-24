// How Molat structure is spelled in an OpenDocument text, shared by export and import. Style names are LibreOffice's own
// where it has one, so its style list and other programs recognise them.

export const odtMime = "application/vnd.oasis.opendocument.text";

/** The section around a blockquote's blocks is named this and a number; a document made elsewhere has no such section. */
export const quoteSectionName = "Blockquote";
export const isQuoteSectionName = (name: string | undefined): boolean => /^Blockquote \d+$/.test(name ?? "");

/** How equations are named, before a number: one in a line of text also when nothing else is in that line. */
export const equationName = "Equation";
export const inlineEquationName = "Equation in text";
export const isInlineEquationName = (name: string | undefined): boolean => /^Equation in text \d+$/.test(name ?? "");

/** The paragraph style of a whole code block, by its name in the style list: "Code block" or "Code block (ts)". */
export const codeBlockStyleName = (language: string | null): string => (language ? `Code block (${language})` : "Code block");

/** The language in a code block style's name; null without one, undefined when the name is another style's. */
export function codeBlockLanguage(styleName: string): string | null | undefined {
  const match = /^Code block(?: \((.+)\))?$/s.exec(styleName);
  return match ? (match[1] ?? null) : undefined;
}

export type ListKind = "bullet" | "ordered" | "task";
export const listStyleNames: Readonly<Record<ListKind, string>> = { bullet: "Molat bullets", ordered: "Molat numbers", task: "Molat tasks" };

/** The glyphs a task item starts with. */
export const taskGlyphs = { done: "☑", open: "☐" } as const;

/** A highlight mark with no color is written yellow, and yellow reads back as no color. */
export const defaultHighlightHex = "#ffff00";
