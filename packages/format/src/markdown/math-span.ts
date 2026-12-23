// TeX in Markdown: `$…$` in a line of text and `$$` around a block. The rule for `$…$` is Pandoc's (its
// `tex_math_dollars` extension), which leaves prices alone: "$5 and $10" is text.

/**
 * Where the TeX opened by the `$` at `text[at]` ends (after its closing `$`), or -1 when it is only a dollar sign. The
 * opening `$` has something other than space right after it, the closing one something other than space right before it
 * and no digit after it, and only the next `$` can close. Neither may be part of `$$`, and the TeX holds no backtick.
 */
export function mathSpanEnd(text: string, at: number): number {
  const first = text[at + 1];
  if (first === undefined || first === "$" || /\s/.test(first)) return -1;
  let close = at + 1;
  while (close < text.length && text[close] !== "$" && text[close] !== "`") close += text[close] === "\\" ? 2 : 1;
  if (text[close] !== "$" || /\s/.test(text[close - 1]!) || /[0-9$]/.test(text[close + 1] ?? "")) return -1;
  return close + 1;
}

/** `tex` as `$…$` with `next` (the character after it) taken into account, or null when that would not read back. */
export function writeMathSpan(tex: string, next: string | undefined): string | null {
  const span = `$${tex}$`;
  return !/[\n\r\0]/.test(tex) && mathSpanEnd(span + (next ?? ""), 0) === span.length ? span : null;
}

/** Whether `line` from `at` on opens a block of TeX: `$$`, with either nothing closing it on the line or `$$` at its very end. */
export function opensMathBlock(line: string, at: number, isInParagraph: boolean): boolean {
  if (!line.startsWith("$$", at)) return false;
  const rest = line.slice(at + 2).trimEnd();
  const next = rest.indexOf("$$");
  if (next === -1) return !isInParagraph || rest === "";
  return next === rest.length - 2 && rest.slice(0, -2).trim() !== "";
}

/** The lines of `tex` between two `$$` lines, or null when a block of TeX would not read back as exactly `tex`. */
export function writeMathBlock(tex: string): string[] | null {
  if (tex === "" || tex !== tex.trim() || /[\r\0]/.test(tex)) return null;
  const lines = tex.split("\n");
  return lines.some((line) => /^[ \t]*$/.test(line) || line.trimEnd().endsWith("$$")) ? null : ["$$", ...lines, "$$"];
}
