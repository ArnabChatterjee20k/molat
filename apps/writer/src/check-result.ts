// The Check pass: what the model may return (read as untrusted input) and how each edit becomes a
// suggestion by the agent. No DOM: this file runs in the browser and in Vitest.
import { blockHash, COMMENT_MARK, contentText, createBlockId, DELETION_MARK, fail, findBlock, INSERTION_MARK, isReviewId, normalizeContent, ok, sliceContent } from "@molat/engine";
import type { Actor, Attrs, BlockId, EditorController, Inline, Operation, Result } from "@molat/engine";
import { isPlainText } from "./plain-text.ts";

/** What a check edit is for. The model picks one; anything else is dropped. */
export const checkKinds = ["clearer", "shorter", "stronger", "specific", "grammar", "tone"] as const;
export type CheckKind = (typeof checkKinds)[number];

/** How each kind is named on a card and in the panel. */
export const kindLabels: Readonly<Record<CheckKind, string>> = {
  clearer: "Clearer",
  shorter: "Shorter",
  stronger: "Stronger verb",
  specific: "More specific",
  grammar: "Grammar",
  tone: "Tone",
};

/** One change the model proposes: replace `find` (plain text, exactly once in the block) with `replace`. */
export interface CheckEdit {
  readonly blockId: BlockId;
  readonly find: string;
  readonly replace: string;
  readonly reason: string;
  readonly kind: CheckKind;
  readonly alternatives: readonly string[];
  /** The name of the active skill the model says this edit follows. Only a name of an active skill is kept. */
  readonly skill?: string;
}

/** The caps on what a model answer may hold. A larger answer is refused before it is parsed. */
export const checkLimits = {
  /** Characters in the whole answer. */
  maxChars: 200_000,
  /** Levels of `[` and `{`. The expected answer has two. */
  maxDepth: 6,
  /** Edits read from one answer; the rest are dropped. */
  maxEdits: 100,
  maxFindChars: 1_000,
  maxReplaceChars: 2_000,
  maxReasonChars: 500,
  maxAlternatives: 3,
  maxAlternativeChars: 500,
} as const;

export interface ParsedCheck {
  readonly edits: readonly CheckEdit[];
  /** Entries of the answer that were not usable edits (wrong shape, unknown kind, too long, past the cap). */
  readonly dropped: number;
}

/** The first level of nesting past `limit`, found in one pass that skips strings. Linear in the text. */
function isNestedTooDeep(text: string, limit: number): boolean {
  let depth = 0;
  let isInString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (isInString) {
      if (ch === 92) i++; // a backslash: the next character is escaped
      else if (ch === 34) isInString = false;
    } else if (ch === 34) isInString = true;
    else if (ch === 91 || ch === 123) {
      if (++depth > limit) return true;
    } else if ((ch === 93 || ch === 125) && depth > 0) depth--;
  }
  return false;
}

/** The answer without a Markdown code fence around it, which models often add. */
function unfenced(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  const firstLineEnd = trimmed.indexOf("\n");
  if (firstLineEnd === -1) return "";
  const body = trimmed.slice(firstLineEnd + 1);
  const close = body.lastIndexOf("```");
  return (close === -1 ? body : body.slice(0, close)).trim();
}

function field(record: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(record, name) ? record[name] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function editFrom(entry: unknown, skills: ReadonlySet<string>): CheckEdit | null {
  if (!isRecord(entry)) return null;
  const blockId = field(entry, "blockId");
  const find = field(entry, "find");
  const replace = field(entry, "replace");
  const reason = field(entry, "reason") ?? "";
  const kind = field(entry, "kind");
  const alternatives = field(entry, "alternatives") ?? [];
  if (!isReviewId(blockId) || !isPlainText(find, checkLimits.maxFindChars) || !isPlainText(replace, checkLimits.maxReplaceChars, true) || find === replace) return null;
  if (!isPlainText(reason, checkLimits.maxReasonChars, true) || typeof kind !== "string" || !(checkKinds as readonly string[]).includes(kind) || !Array.isArray(alternatives)) return null;
  const wordings: string[] = [];
  for (const alternative of alternatives.slice(0, 20)) {
    if (wordings.length === checkLimits.maxAlternatives) break;
    if (isPlainText(alternative, checkLimits.maxAlternativeChars) && alternative !== replace && alternative !== find && !wordings.includes(alternative)) wordings.push(alternative);
  }
  const skill = field(entry, "skill");
  const named = typeof skill === "string" && skills.has(skill) ? { skill } : {};
  return { blockId, find, replace, reason: reason.trim(), kind: kind as CheckKind, alternatives: wordings, ...named };
}

/**
 * Reads the model's answer to a check: a JSON list of edits, or `{ "edits": [...] }`, optionally in a code
 * fence. The answer is untrusted: it is size-capped and depth-capped before it is parsed, every field is
 * checked, and an entry that is not a usable edit is dropped (counted in `dropped`), never repaired. A `skill`
 * the answer names is kept only when it is one of `activeSkills`; any other is ignored.
 */
export function parseCheckResult(answer: string, activeSkills: readonly string[] = []): Result<ParsedCheck> {
  if (answer.length > checkLimits.maxChars) return fail("too_large", `The answer is longer than ${checkLimits.maxChars} characters.`, "Check a shorter part of the document.");
  const text = unfenced(answer);
  if (text === "") return fail("empty_answer", "The model returned no edits.", "Run the check again.");
  if (isNestedTooDeep(text, checkLimits.maxDepth)) return fail("too_deep", "The answer nests deeper than a list of edits can.", "Run the check again.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("invalid_json", "The answer is not valid JSON.", "Run the check again.");
  }
  const list = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(field(parsed, "edits")) ? (field(parsed, "edits") as unknown[]) : null;
  if (list === null) return fail("invalid_shape", 'The answer is not a list of edits or { "edits": [...] }.', "Run the check again.");
  const skills = new Set(activeSkills);
  const edits: CheckEdit[] = [];
  let dropped = Math.max(0, list.length - checkLimits.maxEdits);
  for (const entry of list.slice(0, checkLimits.maxEdits)) {
    const edit = editFrom(entry, skills);
    if (edit) edits.push(edit);
    else dropped++;
  }
  return ok({ edits, dropped });
}

/** Why an edit was not applied. */
export type SkipReason = "block_not_found" | "not_a_text_block" | "not_checked" | "block_changed" | "find_not_found" | "find_not_unique" | "overlaps_suggestion" | "not_asked" | "rejected";

export interface AppliedEdit {
  readonly suggestion: string;
  readonly edit: CheckEdit;
}

export interface SkippedEdit {
  readonly edit: CheckEdit;
  readonly why: SkipReason;
}

export interface CheckOutcome {
  readonly applied: readonly AppliedEdit[];
  readonly skipped: readonly SkippedEdit[];
  /** Suggestions applied whose reason and alternatives could not be saved: their card shows only the change. */
  readonly detailsMissing: number;
}

export interface ApplyCheckOptions {
  /** The agent that made the check: the author of every suggestion. */
  readonly actor: Actor;
  /** The hash (`blockHash`) of each block the model was shown, taken when the check started. Edits to any other block, or to a block that changed since, are skipped. */
  readonly shown: ReadonlyMap<BlockId, string>;
  /** Whether the check may change the words [from, to) of a block. Without it, any. */
  readonly mayChange?: (blockId: BlockId, from: number, to: number) => boolean;
  /** Keeps what a suggestion carries beside the document (its reason, alternatives, skill and kind). */
  readonly saveDetails: (suggestion: string, details: { reason: string; alternatives: readonly string[]; skill?: string; kind: CheckKind }) => Promise<unknown>;
}

function authorAttrs(actor: Actor): Attrs {
  return { kind: actor.kind, id: actor.id, ...(actor.model !== undefined ? { model: actor.model } : {}), ...(actor.runId !== undefined ? { runId: actor.runId } : {}) };
}

function hasSuggestionMark(inlines: readonly Inline[]): boolean {
  return inlines.some((inline) => inline.marks?.some((mark) => mark.type === INSERTION_MARK || mark.type === DELETION_MARK));
}

/**
 * Applies each edit as a suggestion by `options.actor`: the found text is struck through (a `deletion`
 * mark) and the replacement follows it (an `insertion` mark) under one suggestion id, in one transaction
 * guarded by the block's hash. An edit whose `find` is not in its block exactly once, whose block changed
 * since it was shown to the model, or whose words already carry a suggestion is skipped, never applied
 * to other words.
 */
export async function applyCheckEdits(controller: EditorController, edits: readonly CheckEdit[], options: ApplyCheckOptions): Promise<CheckOutcome> {
  const expected = new Map(options.shown);
  const applied: AppliedEdit[] = [];
  const skipped: SkippedEdit[] = [];
  const author = authorAttrs(options.actor);
  for (const edit of edits) {
    const block = findBlock(controller.doc, edit.blockId);
    const skip = (why: SkipReason) => void skipped.push({ edit, why });
    if (!expected.has(edit.blockId)) {
      skip(block ? "not_checked" : "block_not_found");
      continue;
    }
    if (!block) {
      skip("block_not_found");
      continue;
    }
    if (!block.content) {
      skip("not_a_text_block");
      continue;
    }
    const hash = blockHash(block);
    if (hash !== expected.get(edit.blockId)) {
      skip("block_changed");
      continue;
    }
    const text = contentText(block.content);
    const from = text.indexOf(edit.find);
    if (from === -1) {
      skip("find_not_found");
      continue;
    }
    if (text.indexOf(edit.find, from + 1) !== -1) {
      skip("find_not_unique");
      continue;
    }
    const to = from + edit.find.length;
    if (options.mayChange && !options.mayChange(edit.blockId, from, to)) {
      skip("not_asked");
      continue;
    }
    const covered = sliceContent(block.content, from, to);
    if (hasSuggestionMark(covered)) {
      skip("overlaps_suggestion");
      continue;
    }
    const suggestion = "s" + createBlockId();
    const ops: Operation[] = [{ type: "add_mark", blockId: edit.blockId, from, to, mark: { type: DELETION_MARK, attrs: { suggestion, author } } }];
    if (edit.replace !== "") {
      // The new words are written like the first words they replace (bold stays bold), minus anchors that belong to the old text.
      const marks = (covered[0]?.marks ?? []).filter((mark) => mark.type !== COMMENT_MARK);
      const inserted = normalizeContent([{ text: edit.replace, marks: [...marks, { type: INSERTION_MARK, attrs: { suggestion, author } }] }]);
      ops.push({ type: "insert_inline", blockId: edit.blockId, offset: to, inlines: inserted });
    }
    const result = controller.apply({ ops, actor: options.actor, expectedBlocks: { [edit.blockId]: hash } });
    if (!result.ok) {
      skip(result.error.code === "version_conflict" ? "block_changed" : "rejected");
      continue;
    }
    const after = findBlock(controller.doc, edit.blockId);
    if (after) expected.set(edit.blockId, blockHash(after));
    applied.push({ suggestion, edit });
  }
  let detailsMissing = 0;
  for (const { suggestion, edit } of applied) {
    try {
      await options.saveDetails(suggestion, { reason: edit.reason, alternatives: edit.alternatives, ...(edit.skill !== undefined ? { skill: edit.skill } : {}), kind: edit.kind });
    } catch {
      detailsMissing++;
    }
  }
  return { applied, skipped, detailsMissing };
}
