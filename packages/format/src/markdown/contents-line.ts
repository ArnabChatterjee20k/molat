import { contentsDepth, defaultContentsDepth, defaultSchemaSpec, TABLE_OF_CONTENTS, type Attrs, type BlockDefinition } from "@molat/engine";

/** The line a table of contents is written as. */
export const contentsLine = "[TOC]";

/** Whether `contentsLine` says all these attrs say: it lists headings as deep as a table of contents does by itself. */
export function isPlainContents(attrs: Attrs | undefined): boolean {
  return contentsDepth(attrs) === defaultContentsDepth;
}

/** Reads the lines Markdown tools take for a table of contents: `[TOC]` in any case, and GitLab's `[[_TOC_]]`. */
export const contentsLineBlock: BlockDefinition = {
  type: TABLE_OF_CONTENTS,
  spec: defaultSchemaSpec.blocks[TABLE_OF_CONTENTS]!,
  fromMarkdown: (line) => (/^(?:\[toc\]|\[\[_toc_\]\])$/i.test(line) ? {} : null),
  commands: new Map(),
};
