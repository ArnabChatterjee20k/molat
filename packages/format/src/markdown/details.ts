// `<details>` in Markdown: a blank line ends an HTML block, so the tags of one toggle are usually in different blocks
// with Markdown between them. This finds which opening tag goes with which closing tag.
import type { FlowNode } from "./syntax.ts";

export interface DetailsTag {
  readonly start: number;
  readonly end: number;
  readonly isClosing: boolean;
}

/** The `<details>` and `</details>` tags in a piece of HTML that have no partner in it, in order. Reads the text once. */
export function unmatchedDetailsTags(html: string): DetailsTag[] {
  const tags: DetailsTag[] = [];
  const pattern = /<!--|<\/?details(?=[\s/>])/gi;
  for (let found = pattern.exec(html); found; found = pattern.exec(html)) {
    const isComment = found[0] === "<!--";
    const close = html.indexOf(isComment ? "-->" : ">", pattern.lastIndex);
    if (close === -1) break;
    pattern.lastIndex = close + (isComment ? 3 : 1);
    if (isComment) continue;
    const isClosing = found[0][1] === "/";
    if (isClosing && tags.length > 0 && !tags[tags.length - 1]!.isClosing) tags.pop();
    else tags.push({ start: found.index, end: pattern.lastIndex, isClosing });
  }
  return tags;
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
