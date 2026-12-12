import type { Attrs, JsonValue } from "./model.ts";

/** How a block holds its content. See `Block` in model.ts. */
export type BlockKind = "text" | "container" | "atom";

export interface AttrSpec {
  readonly default?: JsonValue;
  /** Validates a value; return false to reject it. */
  readonly validate?: (value: JsonValue) => boolean;
}

export interface BlockSpec {
  readonly kind: BlockKind;
  readonly attrs?: Readonly<Record<string, AttrSpec>>;
  /** Container blocks: block types allowed as children. Text blocks: ignored. */
  readonly children?: readonly string[];
  /** Text blocks: mark types allowed inside. Omitted means all; empty means none (e.g. code block). */
  readonly marks?: readonly string[];
  /** Text blocks: inline atom types allowed inside. Omitted means all. */
  readonly atoms?: readonly string[];
  /** Block type Enter creates after this one, e.g. heading → paragraph. Defaults to the same type. */
  readonly next?: string;
  /** Text blocks: the text is code, so Enter and pasted line breaks insert "\n" instead of splitting the block. */
  readonly code?: boolean;
  /** Container blocks: this is a list. Its first `children` type is the item type (e.g. bullet_list → list_item). */
  readonly list?: boolean;
}

export interface MarkSpec {
  readonly attrs?: Readonly<Record<string, AttrSpec>>;
  /** Whether typing at the edge of the mark extends it. Links: false. Bold: true. */
  readonly inclusive?: boolean;
  /** Whether several marks of this type with different attrs may cover the same text (comments: true; links: false). */
  readonly allowsOverlap?: boolean;
  /** Mark types that cannot be on the same text, e.g. code excludes everything. */
  readonly excludes?: readonly string[];
}

export interface AtomSpec {
  readonly attrs?: Readonly<Record<string, AttrSpec>>;
}

/** What a document may contain. Every operation is checked against it. */
export interface SchemaSpec {
  readonly blocks: Readonly<Record<string, BlockSpec>>;
  readonly marks: Readonly<Record<string, MarkSpec>>;
  readonly atoms: Readonly<Record<string, AtomSpec>>;
  /** Block types allowed at the top level of the document. */
  readonly topLevel: readonly string[];
  /** Block type used for an empty document and as the default text block. */
  readonly defaultBlock: string;
}

export type { Attrs };
