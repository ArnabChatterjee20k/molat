import type { Block, BlockDefinition, SchemaSpec } from "@molat/engine";
import { ContentsLists } from "./contents.ts";
import { installStyles } from "./style.ts";
import { customBlockRenderers } from "./custom-blocks.ts";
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
  /** Blocks drawn by their own element, as in the editor (`ViewOptions.customBlocks`). `blocks` wins where both name a type. */
  readonly customBlocks?: readonly BlockDefinition[];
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

/** Renders blocks into `container` with the same renderers and base styles as the editor, but nothing is editable. */
export function renderReadOnly(container: HTMLElement, options: ReadOnlyBlocksOptions = {}): ReadOnlyBlocks {
  installStyles(container.ownerDocument);
  container.classList.add("molat-view");
  const tree = new BlockTree(
    container,
    {
      blocks: { ...defaultBlockRenderers, ...customBlockRenderers(options.customBlocks ?? []), ...options.blocks },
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
