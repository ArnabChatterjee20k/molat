import type { Block, SchemaSpec } from "@molat/engine";
import { ContentsLists } from "./contents.ts";
import {
  BlockTree,
  defaultAtomRenderers,
  defaultBlockRenderers,
  defaultMarkRenderers,
  type AtomRenderer,
  type BlockRenderer,
  type MarkRenderer,
} from "./render.ts";

export interface ReadOnlyBlocksOptions {
  readonly schema?: SchemaSpec;
  readonly blocks?: Readonly<Record<string, BlockRenderer>>;
  readonly marks?: Readonly<Record<string, MarkRenderer>>;
  readonly atoms?: Readonly<Record<string, AtomRenderer>>;
}

/** Blocks shown without editing (a slide, a preview), kept in step as they change. */
export interface ReadOnlyBlocks {
  /** Renders `blocks` into the container. Blocks that didn't change keep their elements. */
  update(blocks: readonly Block[]): void;
  /** Empties the container and forgets what was rendered. */
  clear(): void;
}

/** Renders blocks into `container` with the same renderers as the editor, but nothing is editable. */
export function renderReadOnly(container: HTMLElement, options: ReadOnlyBlocksOptions = {}): ReadOnlyBlocks {
  const tree = new BlockTree(
    container,
    {
      blocks: { ...defaultBlockRenderers, ...options.blocks },
      marks: { ...defaultMarkRenderers, ...options.marks },
      atoms: { ...defaultAtomRenderers, ...options.atoms },
    },
    options.schema,
  );
  const contents = new ContentsLists(container);
  return {
    update: (blocks) => {
      tree.update(blocks);
      contents.update(blocks);
    },
    clear: () => tree.reset(),
  };
}
