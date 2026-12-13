import type { Attrs, BlockDefinition, BlockMenuInput, EditorController, RunOptions } from "@molat/engine";

/** A kind of block someone can turn the current block into, or insert, with the command that does it. */
export interface BlockChoice {
  readonly value: string;
  readonly label: string;
  readonly keywords: readonly string[];
  /** Short text shown as the choice's icon in the slash menu. */
  readonly glyph: string;
  readonly command: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** The block type and attrs that mean this choice is the current block. Absent for inserted blocks. */
  readonly current?: { readonly name: string; readonly attrs?: Attrs };
  /** A value to ask for before running the command, passed as `args[input.name]`. */
  readonly input?: BlockMenuInput;
}

const heading = (level: 1 | 2 | 3): BlockChoice => ({
  value: `heading-${level}`,
  label: `Heading ${level}`,
  keywords: ["heading", "title", `h${level}`],
  glyph: `H${level}`,
  command: "setBlockType",
  args: { type: "heading", attrs: { level } },
  current: { name: "heading", attrs: { level } },
});

const textStyle = (value: string, label: string, glyph: string, keywords: string[]): BlockChoice => ({
  value,
  label,
  keywords,
  glyph,
  command: "setBlockType",
  args: { type: value },
  current: { name: value },
});

const list = (value: string, label: string, glyph: string, keywords: string[]): BlockChoice => ({
  value,
  label,
  keywords,
  glyph,
  command: "toggleList",
  args: { type: value },
  current: { name: value },
});

// Engine gap: horizontal rules and images are inserted with "insertBlock", which the
// agreed command list doesn't name yet (#40). `can` disables them until then.
const inserted = (value: string, label: string, glyph: string, keywords: string[]): BlockChoice => ({
  value,
  label,
  keywords,
  glyph,
  command: "insertBlock",
  args: { type: value },
});

export const paragraphChoice = textStyle("paragraph", "Text", "Aa", ["paragraph", "plain", "body"]);

const headingChoices = [heading(1), heading(2), heading(3)];
const codeBlockChoice = textStyle("code_block", "Code block", "</>", ["code", "pre", "snippet"]);

/** The styles a text block can take, in the toolbar's block select. */
export const textBlockChoices: readonly BlockChoice[] = [paragraphChoice, ...headingChoices, codeBlockChoice];

/** Puts the selected blocks in a quote, or takes them out of the one they're in. */
export const quoteChoice: BlockChoice = {
  value: "blockquote",
  label: "Quote",
  keywords: ["blockquote", "citation"],
  glyph: "“",
  command: "toggleContainer",
  args: { type: "blockquote" },
  current: { name: "blockquote" },
};

export const listChoices: readonly BlockChoice[] = [
  list("bullet_list", "Bulleted list", "•", ["bullet", "unordered", "ul"]),
  list("ordered_list", "Numbered list", "1.", ["ordered", "numbered", "ol"]),
  list("task_list", "To-do list", "☐", ["task", "todo", "checkbox", "checklist"]),
];

/** Choices that put blocks in a container and take them out again: the toolbar's toggles. */
export const containerChoices: readonly BlockChoice[] = [...listChoices, quoteChoice];

/** Everything the slash menu offers. */
export const slashChoices: readonly BlockChoice[] = [
  paragraphChoice,
  ...headingChoices,
  quoteChoice,
  codeBlockChoice,
  ...listChoices,
  inserted("horizontal_rule", "Divider", "—", ["horizontal rule", "hr", "separator", "line"]),
  inserted("image", "Image", "▣", ["picture", "photo", "img"]),
];

/** Slash menu choices for custom blocks that declare a menu entry, in the order given. */
export function customBlockChoices(blocks: readonly BlockDefinition[]): BlockChoice[] {
  return blocks.flatMap((block) =>
    block.menu
      ? [
          {
            value: `block:${block.type}`,
            label: block.menu.label,
            keywords: block.menu.keywords ?? [],
            glyph: block.menu.icon ?? "",
            command: block.menu.command,
            args: block.menu.args ?? {},
            ...(block.menu.input ? { input: block.menu.input } : {}),
          },
        ]
      : [],
  );
}

export function isCurrent(controller: EditorController, choice: BlockChoice): boolean {
  return choice.current ? controller.isActive(choice.current.name, choice.current.attrs) : false;
}

export function choose(controller: EditorController, choice: BlockChoice, options?: RunOptions): void {
  controller.run(choice.command, choice.args, options);
}

export function canChoose(controller: EditorController, choice: BlockChoice): boolean {
  // A choice that asks for a value can't be checked before it has one; its prompt reports a refusal.
  return choice.input ? true : controller.can(choice.command, choice.args);
}
