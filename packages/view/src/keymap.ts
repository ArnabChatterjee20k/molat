import { contentLength, findBlock } from "@molat/engine";
import type { Actor, Block, BlockId, EditorController } from "@molat/engine";
import { signedTextRule, webAddressRule } from "./typed-marks.ts";

/** A named controller command bound to a key. `fallThrough` lets the browser act when the command fails (Tab moves focus), unless suggestion mode refused it. */
export interface KeyBinding {
  readonly command: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly fallThrough?: boolean;
}

/** Keys are written like "Mod-b" or "Shift-Mod-z". Mod is Cmd on Apple platforms and Ctrl elsewhere. */
export type Keymap = Readonly<Record<string, KeyBinding>>;

export const defaultKeymap: Keymap = {
  "Mod-b": { command: "toggleMark", args: { type: "bold" } },
  "Mod-i": { command: "toggleMark", args: { type: "italic" } },
  "Mod-u": { command: "toggleMark", args: { type: "underline" } },
  "Shift-Mod-x": { command: "toggleMark", args: { type: "strike" } },
  "Mod-e": { command: "toggleMark", args: { type: "code" } },
  "Mod-z": { command: "undo" },
  "Shift-Mod-z": { command: "redo" },
  "Mod-y": { command: "redo" },
  // Number-row keys, read by position (see keyNameOf): Shift+8 is "*" in US English and "8" in French.
  "Shift-Mod-7": { command: "toggleList", args: { type: "ordered_list" } },
  "Shift-Mod-8": { command: "toggleList", args: { type: "bullet_list" } },
  "Shift-Mod-9": { command: "toggleList", args: { type: "task_list" } },
  "Mod-Enter": { command: "toggleChecked", fallThrough: true },
  Tab: { command: "indent", fallThrough: true },
  "Shift-Tab": { command: "outdent", fallThrough: true },
};

const MODIFIER_ORDER = ["Alt", "Ctrl", "Meta", "Mod", "Shift"] as const;

export function isApplePlatform(nav: Navigator | undefined): boolean {
  const platform = (nav as Navigator & { userAgentData?: { platform?: string } })?.userAgentData?.platform ?? nav?.platform ?? "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** Writes a key description in one canonical form, so "Mod-Shift-z" and "Shift-Mod-Z" match. */
export function normalizeKeyName(name: string, isApple: boolean): string {
  const parts = name.split(/-(?!$)/);
  let key = parts.pop()!;
  const mods = new Set<string>();
  for (const part of parts) {
    const p = part[0]!.toUpperCase() + part.slice(1).toLowerCase();
    if (p === "Cmd" || p === "Command") mods.add(isApple ? "Mod" : "Meta");
    else if (p === "Control") mods.add("Ctrl");
    else if (p === "Option") mods.add("Alt");
    else mods.add(p);
  }
  if (mods.has(isApple ? "Meta" : "Ctrl")) {
    mods.delete(isApple ? "Meta" : "Ctrl");
    mods.add("Mod");
  }
  if (key.length === 1) key = key.toLowerCase();
  return [...MODIFIER_ORDER.filter((m) => mods.has(m)), key].join("-");
}

/** One or two letters (or combining signs), none of them Latin: what a non-Latin layout gives a letter key. */
function isOtherScriptLetter(key: string): boolean {
  return /^[\p{L}\p{M}]{1,2}$/u.test(key) && !/\p{Script=Latin}/u.test(key);
}

/** The canonical key name of a keyboard event. */
export function keyNameOf(event: KeyboardEvent, isApple: boolean): string {
  let key = event.key;
  // With Alt (Option on macOS) the key is a symbol; the physical letter is what shortcuts mean.
  if (event.altKey && /^Key[A-Z]$/.test(event.code)) key = event.code.slice(3);
  // With Ctrl or Cmd a number-row key is a shortcut by position: the character it gives varies by layout and with Shift.
  else if ((event.ctrlKey || event.metaKey) && /^Digit[0-9]$/.test(event.code)) key = event.code.slice(5);
  // With Ctrl or Cmd, a letter of another script (Russian и at B, a Hindi vowel sign, Arabic's two-letter لا)
  // means the Latin letter at that position. Any Latin letter, accented ones included (BÉPO à, Turkish ç),
  // keeps its label, so Dvorak and BÉPO follow the keycaps; punctuation keeps its name.
  else if ((event.ctrlKey || event.metaKey) && /^Key[A-Z]$/.test(event.code) && isOtherScriptLetter(key)) key = event.code.slice(3);
  const mods: string[] = [];
  if (event.altKey) mods.push("Alt");
  if (event.ctrlKey) mods.push("Ctrl");
  if (event.metaKey) mods.push("Meta");
  if (event.shiftKey) mods.push("Shift");
  return normalizeKeyName([...mods, key].join("-"), isApple);
}

export function compileKeymap(keymap: Keymap, isApple: boolean): Map<string, KeyBinding> {
  const compiled = new Map<string, KeyBinding>();
  for (const [name, binding] of Object.entries(keymap)) compiled.set(normalizeKeyName(name, isApple), binding);
  return compiled;
}

/** What an input rule gets when its pattern matches the text before the caret. */
export interface InputRuleMatch {
  readonly controller: EditorController;
  readonly actor: Actor;
  readonly blockId: BlockId;
  /** Range of the matched text in the block. */
  readonly from: number;
  readonly to: number;
  readonly match: RegExpExecArray;
  /** The text is a line that Enter or Shift+Enter has just ended: the caret is on the next one. See `InputRule.runsAtLineEnd`. */
  readonly isLineEnd?: true;
}

/**
 * Runs after text is typed (not pasted or composed). `match` is tested against the block's
 * text up to the caret, so anchor it with `$`. `apply` returns whether it handled the match.
 */
export interface InputRule {
  readonly match: RegExp;
  readonly apply: (rule: InputRuleMatch) => boolean;
  /** Runs on a line too when Enter or Shift+Enter ends it, with the text before the break. */
  readonly runsAtLineEnd?: true;
}

/** An input rule that deletes the typed marker and runs a block command, if the controller can. One undo brings the marker back as text. */
export function blockCommandRule(match: RegExp, command: string, args: (m: RegExpExecArray) => Record<string, unknown>): InputRule {
  return {
    match,
    apply: ({ controller, blockId, from, to, match: m }) => {
      const commandArgs = args(m);
      if (!controller.can(command, commandArgs)) return false;
      const caret = { blockId, offset: from };
      const before = { ops: [{ type: "remove_inline" as const, blockId, offset: from, length: to - from }], selectionAfter: { kind: "text" as const, anchor: caret, head: caret } };
      return controller.run(command, commandArgs, { before }).ok;
    },
  };
}

/** Whether a block is in a quote, at any depth. */
function isInQuote(blocks: readonly Block[], blockId: BlockId): boolean {
  const open = blocks.map((block) => ({ block, isQuoted: false }));
  for (let next = open.pop(); next; next = open.pop()) {
    const { block, isQuoted } = next;
    if (block.id === blockId) return isQuoted;
    for (const child of block.children ?? []) open.push({ block: child, isQuoted: isQuoted || block.type === "blockquote" });
  }
  return false;
}

const quoteRule = blockCommandRule(/^> $/, "toggleContainer", () => ({ type: "blockquote" }));

const dividerRule = blockCommandRule(/^---$/, "insertAtom", () => ({ type: "horizontal_rule" }));

/**
 * Markdown shortcuts: "# ", "- ", "1. ", "[] ", "> " and "```" typed at the start of a block, "---" on a line of its own,
 * text between signs ("**bold**", "*italic*", "_italic_", "`code`", "~~strike~~"), and web addresses.
 */
export const markdownInputRules: readonly InputRule[] = [
  blockCommandRule(/^(#{1,6}) $/, "setBlockType", (m) => ({ type: "heading", attrs: { level: m[1]!.length } })),
  blockCommandRule(/^[-*] $/, "toggleList", () => ({ type: "bullet_list" })),
  blockCommandRule(/^1\. $/, "toggleList", () => ({ type: "ordered_list" })),
  blockCommandRule(/^\[ ?\] $/, "toggleList", () => ({ type: "task_list" })),
  // In a quote the command would take the block out of it, so there "> " stays as typed.
  { match: quoteRule.match, apply: (rule) => !isInQuote(rule.controller.doc.blocks, rule.blockId) && quoteRule.apply(rule) },
  blockCommandRule(/^```$/, "setBlockType", () => ({ type: "code_block" })),
  { match: dividerRule.match, apply: (rule) => contentLength(findBlock(rule.controller.doc, rule.blockId)?.content ?? []) === rule.to && dividerRule.apply(rule) },
  signedTextRule,
  webAddressRule,
];
