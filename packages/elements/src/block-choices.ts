import { calloutTones, isSafeMediaSrc, isSafeSrc } from "@molat/engine";
import type { Attrs, BlockDefinition, BlockMenuInput, EditorController, RunOptions } from "@molat/engine";
import { canEdit, isReadOnly, runEdit } from "./read-only.ts";

/** A kind of block someone can turn the current block into, or insert, with the command that does it. */
export interface BlockChoice {
  readonly value: string;
  readonly label: string;
  readonly keywords: readonly string[];
  /** Short text shown as the choice's icon in the slash menu. */
  readonly glyph: string;
  readonly command: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** The args for the words typed to find the choice, when they say more than its name does; else undefined. */
  argsFor?(typed: string): Readonly<Record<string, unknown>> | undefined;
  /** The block type and attrs that mean this choice is the current block. Absent for inserted blocks. */
  readonly current?: { readonly name: string; readonly attrs?: Attrs };
  /** The tag of the caret menu this choice opens, instead of running `command` itself. */
  readonly opens?: string;
  /** A value to ask for before running the command, passed as `args[input.name]`. */
  readonly input?: BlockMenuInput;
  /** Set when the value asked for is one of the block's attrs: it is passed as `args.attrs[input.name]`. */
  readonly inputIsAttr?: true;
  /** Whether a value typed for `input` can be used. Without it, any value goes to the command. */
  readonly accepts?: (value: string) => boolean;
  /** Shown when `accepts` refuses a value: what would work instead. */
  readonly refusedValueMessage?: string;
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

// Block atoms go in after the current block, replacing it when it is empty.
const inserted = (value: string, label: string, glyph: string, keywords: string[]): BlockChoice => ({
  value,
  label,
  keywords,
  glyph,
  command: "insertAtom",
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

/** Puts the selected blocks in a callout, or takes them out of the one they're in. Found by a tone's name, it has that tone; its menu changes it. */
export const calloutChoice: BlockChoice = {
  value: "callout",
  label: "Callout",
  keywords: ["note", "tip", "important", "warning", "caution", "info", "alert", "admonition"],
  glyph: "!",
  command: "toggleContainer",
  args: { type: "callout" },
  argsFor: (typed) => {
    const start = typed.trim().toLowerCase();
    const tone = start === "" || "callout".startsWith(start) ? undefined : Object.keys(calloutTones).find((name) => name.startsWith(start));
    return tone ? { type: "callout", attrs: { tone } } : undefined;
  },
  current: { name: "callout" },
};

/** Makes the selected blocks a toggle, the first of them its title. Also in another toggle, where it starts one inside it. */
export const toggleChoice: BlockChoice = {
  value: "toggle",
  label: "Toggle",
  keywords: ["collapse", "expand", "details", "accordion", "fold", "hide", "faq"],
  glyph: "▸",
  command: "toggleContainer",
  args: { type: "toggle", nests: true },
};

/** Puts the selected blocks in the first of this many columns. In columns already, gives them this many. */
const columnsChoice = (count: number): BlockChoice => ({
  value: `columns-${count}`,
  label: `${count} columns`,
  keywords: [`${count}columns`, "columns", "layout", "side by side", "split"],
  glyph: "▥",
  command: "setColumns",
  args: { count },
});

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
  calloutChoice,
  toggleChoice,
  codeBlockChoice,
  ...listChoices,
  inserted("horizontal_rule", "Divider", "—", ["horizontal rule", "hr", "separator", "line"]),
  {
    ...inserted("image", "Image", "▣", ["picture", "photo", "img"]),
    input: { name: "src", label: "Paste an image link" },
    inputIsAttr: true,
    accepts: isImageLink,
    refusedValueMessage: "Enter an image link, like example.com/cat.png.",
  },
  linkedFile("video_player", "Video", "▷", ["movie", "clip", "film", "mp4"], "Paste a link to a video file", "Enter a link to a video file, like example.com/clip.mp4."),
  linkedFile("audio_player", "Audio", "♪", ["sound", "music", "recording", "podcast", "mp3"], "Paste a link to an audio file", "Enter a link to an audio file, like example.com/talk.mp3."),
  linkedFile("file_download", "File", "⇩", ["attachment", "download", "document", "pdf", "upload"], "Paste a link to a file", "Enter a link to a file, like example.com/report.pdf."),
  columnsChoice(2),
  columnsChoice(3),
  // Chosen in the slash menu, it opens the table size grid; the args are the grid's starting size.
  {
    value: "table",
    label: "Table",
    keywords: ["grid", "rows", "columns", "spreadsheet"],
    glyph: "▦",
    command: "insertTable",
    args: { rows: 3, columns: 3, headerRow: true },
  },
  // After Table, which "/table" is for, as the table is after the columns, for "/columns".
  inserted("table_of_contents", "Table of contents", "≡", ["toc", "contents", "outline", "headings", "index"]),
  // Chosen in the slash menu, these open the equation field; the args stand in for what is typed there.
  { ...inserted("math_block", "Equation", "∑", ["math", "formula", "latex", "tex", "block equation"]), args: { type: "math_block", attrs: { tex: "x" } } },
  { ...inserted("math", "Inline equation", "x²", ["math", "formula", "latex", "tex"]), args: { type: "math", attrs: { tex: "x" } } },
];

/** A block that shows the file at a link, asked for in a field. */
function linkedFile(value: string, label: string, glyph: string, keywords: string[], inputLabel: string, refusedValueMessage: string): BlockChoice {
  return { ...inserted(value, label, glyph, keywords), input: { name: "src", label: inputLabel }, inputIsAttr: true, accepts: (typed) => isImageLink(typed) && isSafeMediaSrc(typed), refusedValueMessage };
}

/** Choices the slash menu offers while the page has the menu they open. */
export const caretMenuChoices: readonly BlockChoice[] = [
  { value: "emoji", label: "Emoji", keywords: ["smiley", "emoticon", "icon", "reaction"], glyph: "☺", command: "insertText", args: { text: "🙂" }, opens: "molat-emoji-menu" },
  { value: "mention", label: "Mention someone", keywords: ["person", "people", "user", "at", "@"], glyph: "@", command: "insertAtom", args: { type: "mention", attrs: { id: "someone" } }, opens: "molat-mention-menu" },
];

/**
 * A source that can be shown as it is: no spaces or control characters (a browser drops them, so a
 * scheme could hide behind them), and safe to load as written and with character references decoded.
 */
function isImageLink(value: string): boolean {
  return !/[\s\u0000-\u001f\u007f]/.test(value) && isSafeSrc(value);
}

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

/** Runs a choice. `typed` is what was typed to find it. */
export function choose(controller: EditorController, choice: BlockChoice, options?: RunOptions, typed = ""): void {
  runEdit(controller, choice.command, choice.argsFor?.(typed) ?? choice.args, options);
}

/** The choice's command args with a value typed for its input; null when the choice doesn't accept it. */
export function argsWith(choice: BlockChoice, value: string): Readonly<Record<string, unknown>> | null {
  const input = choice.input;
  if (!input || (choice.accepts && !choice.accepts(value))) return null;
  if (!choice.inputIsAttr) return { ...choice.args, [input.name]: value };
  const attrs = typeof choice.args.attrs === "object" && choice.args.attrs !== null ? choice.args.attrs : {};
  return { ...choice.args, attrs: { ...attrs, [input.name]: value } };
}

export function canChoose(controller: EditorController, choice: BlockChoice): boolean {
  // A choice that asks for a value can't be checked before it has one; its prompt reports a refusal.
  return choice.input ? !isReadOnly(controller) : canEdit(controller, choice.command, choice.args);
}
