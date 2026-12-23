// Spaces and tabs at the ends of a line. A regex such as /[ \t]*$/ rescans a run of blanks from each
// blank in it, which is quadratic in the run, so these count from the end instead.

const isBlank = (code: number): boolean => code === 32 || code === 9;

/** How many spaces and tabs `text` ends with. */
export function trailingBlanks(text: string): number {
  let end = text.length;
  while (end > 0 && isBlank(text.charCodeAt(end - 1))) end--;
  return text.length - end;
}

/** How many spaces and tabs `text` starts with. */
export function leadingBlanks(text: string): number {
  let start = 0;
  while (start < text.length && isBlank(text.charCodeAt(start))) start++;
  return start;
}

/** `text` with each line break, and the blanks around it, as one space. */
export function joinLines(text: string): string {
  if (!text.includes("\n")) return text;
  const lines = text.split("\n");
  return lines
    .map((line, i) => {
      const start = i === 0 ? 0 : leadingBlanks(line);
      const end = i === lines.length - 1 ? line.length : line.length - trailingBlanks(line);
      return line.slice(start, Math.max(start, end));
    })
    .join(" ");
}
