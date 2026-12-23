// `<details>` in Markdown: a blank line ends an HTML block, so the tags of one toggle are usually in different blocks
// with Markdown between them. This finds which opening tag goes with which closing tag.
import type { FlowNode } from "./syntax.ts";

export interface DetailsTag {
  readonly start: number;
  readonly end: number;
  readonly isClosing: boolean;
}

/** Elements whose content is text to HTML, whatever tags it seems to hold. */
const RAW_TEXT = /^<(script|style|textarea|title)$/i;

/** Where the tag whose name ends at `from` ends, past its `>`; -1 when it never does. A `>` in a quoted value doesn't end it. */
function tagEnd(html: string, from: number): number {
  for (let i = from; i < html.length; i++) {
    if (html[i] === ">") return i + 1;
    if (html[i] !== "=") continue;
    while (/\s/.test(html[i + 1] ?? "")) i++;
    const quote = html[i + 1];
    if (quote !== '"' && quote !== "'") continue;
    i = html.indexOf(quote, i + 2);
    if (i === -1) return -1;
  }
  return -1;
}

/** The `<details>` and `</details>` tags in a piece of HTML that have no partner in it, in order. Reads the text once. */
export function unmatchedDetailsTags(html: string): DetailsTag[] {
  const tags: DetailsTag[] = [];
  const pattern = /<!--|<\/?[a-z][^\s/>]*/gi;
  for (let found = pattern.exec(html); found; found = pattern.exec(html)) {
    if (found[0].startsWith("<!--")) {
      // `<!-->` and `<!--->` are whole comments.
      const close = html.indexOf("-->", found.index + 2);
      if (close === -1) break;
      pattern.lastIndex = close + 3;
      continue;
    }
    const end = tagEnd(html, pattern.lastIndex);
    if (end === -1) break;
    pattern.lastIndex = end;
    const rawText = RAW_TEXT.exec(found[0])?.[1];
    if (rawText !== undefined) {
      const closing = new RegExp(`</${rawText}(?=[\\s/>])`, "gi");
      closing.lastIndex = end;
      const close = closing.exec(html);
      if (!close) break;
      pattern.lastIndex = close.index;
      continue;
    }
    if (!/^<\/?details$/i.test(found[0])) continue;
    const isClosing = found[0][1] === "/";
    if (isClosing && tags.length > 0 && !tags[tags.length - 1]!.isClosing) tags.pop();
    else tags.push({ start: found.index, end, isClosing });
  }
  return tags;
}

/** Where a comment starts when nothing but spaces is before it; -1 otherwise. */
function commentStart(html: string, from: number): number {
  let at = from;
  while (at < html.length && /\s/.test(html[at]!)) at++;
  return html.startsWith("<!--", at) ? at : -1;
}

/** Whether HTML ends right after an opening `<summary>`: a blank line ended the block, and the title is the Markdown after it. */
export function endsInOpenSummary(html: string): boolean {
  const start = html.lastIndexOf("<");
  return /^<summary(?:\s[^>]*)?>\s*$/i.test(html.slice(start));
}

/**
 * Sibling nodes with their HTML cut so that each `<details>` left open starts a node and each `</details>` that closes one
 * is a node, and for each such opener the index of its closer. An opener without a closer isn't in the map.
 */
export function pairDetails(nodes: readonly FlowNode[]): { readonly nodes: readonly FlowNode[]; readonly closes: ReadonlyMap<number, number> } {
  const closes = new Map<number, number>();
  const cut: FlowNode[] = [];
  const open: number[] = [];
  let hasDetails = false;
  for (const node of nodes) {
    const tags = node.type === "html" ? unmatchedDetailsTags(node.value) : [];
    if (node.type !== "html" || tags.length === 0) {
      cut.push(node);
      continue;
    }
    hasDetails = true;
    let from = 0;
    const cutTo = (end: number): void => {
      // A comment is a node of its own, so what follows it isn't taken for part of it.
      for (let start = commentStart(node.value, from); start !== -1 && start < end; start = commentStart(node.value, from)) {
        const close = node.value.indexOf("-->", start + 2);
        if (close === -1 || close + 3 > end) break;
        cut.push({ ...node, value: node.value.slice(start, close + 3) });
        from = close + 3;
      }
      const value = node.value.slice(from, end);
      if (value.trim() !== "") cut.push({ ...node, value });
      from = end;
    };
    for (const { start, end, isClosing } of tags) {
      cutTo(start);
      if (isClosing) {
        const opener = open.pop();
        if (opener !== undefined) closes.set(opener, cut.length);
        cutTo(end);
      } else open.push(cut.length);
    }
    cutTo(node.value.length);
  }
  return hasDetails ? { nodes: cut, closes } : { nodes, closes };
}
