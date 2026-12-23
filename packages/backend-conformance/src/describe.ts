// Registers the rules as Vitest tests, one test per rule.
import { describe, it } from "vitest";
import { assetStoreRules } from "./asset-store-rules.ts";
import { commentStoreRules } from "./comment-store-rules.ts";
import { documentStoreRules } from "./document-store-rules.ts";
import { presenceChannelRules } from "./presence-channel-rules.ts";
import { suggestionDetailsStoreRules } from "./suggestion-details-rules.ts";
import {
  defaultSettleMs,
  type AssetStoreSubject,
  type CommentStoreSubject,
  type DocumentStoreSubject,
  type PresenceChannelSubject,
  type Rule,
  type RuleContext,
  type SuggestionDetailsStoreSubject,
  type UpdateChannelSubject,
} from "./subject.ts";
import { RuleSkipped, seededRandom } from "./support.ts";
import { updateChannelRules } from "./update-channel-rules.ts";

export interface KitOptions {
  /** How long any one backend call may take, in ms. Default 2000; raise it for a backend over a real network. */
  timeoutMs?: number;
  /** Seed for the random edits and delays. Default 1; a failure message names the seed to repeat it. */
  seed?: number;
  /**
   * Rules the backend is known to break today, by rule id, each with the reason or the issue that tracks it. A gap can
   * also name how the rule fails (`failsWith`, a phrase or pattern matched against the rule's failure message, without the rule and seed the kit appends), so a different break in
   * the same rule isn't hidden behind it. Once the backend keeps the rule, its test fails until the entry is removed.
   */
  knownGaps?: Readonly<Record<string, KnownGap>>;
}

/** Why a backend breaks a rule today, and optionally how the rule's failure message reads. */
export type KnownGap = string | { readonly reason: string; readonly failsWith?: string | RegExp };

let documentCount = 0;

/** The context one rule runs with: fresh document ids, the timeouts and a seeded random source. */
export function ruleContext(ruleId: string, options: KitOptions = {}, subject: { readonly settleMs?: number } = {}): RuleContext {
  const run = Math.random().toString(36).slice(2, 8);
  return {
    documentId: () => `conformance-${ruleId}-${run}-${++documentCount}`,
    timeoutMs: options.timeoutMs ?? 2000,
    settleMs: subject.settleMs ?? defaultSettleMs,
    random: seededRandom(options.seed ?? 1),
  };
}

function reasonOf(gap: KnownGap): string {
  return typeof gap === "string" ? gap : gap.reason;
}

/**
 * Runs one rule. With a known gap, the rule must fail, and with `failsWith`, fail that way: a pass or a different failure
 * throws. A rule whose optional part is missing throws RuleSkipped either way.
 * @internal
 */
export async function checkRule<Subject extends { readonly settleMs?: number }>(
  rule: Rule<Subject>,
  subject: Subject,
  options: KitOptions,
  gap: KnownGap | undefined,
): Promise<void> {
  const seed = options.seed ?? 1;
  let failure: unknown;
  /** The rule's own message, before the rule and seed are added: what `failsWith` is matched against. */
  let ruleMessage = "";
  try {
    await rule.check(subject, ruleContext(rule.id, options, subject));
  } catch (error) {
    if (error instanceof RuleSkipped) throw error;
    ruleMessage = error instanceof Error ? error.message : String(error);
    if (error instanceof Error) error.message += ` (rule ${rule.id}, seed ${seed})`;
    if (gap === undefined) throw error;
    failure = error;
  }
  if (gap === undefined) return;
  if (failure === undefined) {
    throw new Error(`rule ${rule.id} now passes, so its known gap ("${reasonOf(gap)}") can be removed from knownGaps`);
  }
  const expected = typeof gap === "string" ? undefined : gap.failsWith;
  const message = failure instanceof Error ? failure.message : String(failure);
  // `search` ignores lastIndex, so a pattern with the g or y flag matches the same way on every rule that shares it.
  const isExpected = expected === undefined || (typeof expected === "string" ? ruleMessage.includes(expected) : ruleMessage.search(expected) !== -1);
  if (!isExpected) {
    throw new Error(`rule ${rule.id} has a known gap ("${reasonOf(gap)}") but failed another way: ${message}`, { cause: failure });
  }
}

function describeRules<Subject extends { readonly settleMs?: number }>(name: string, rules: readonly Rule<Subject>[], subject: Subject, options: KitOptions): void {
  const knownGaps = options.knownGaps ?? {};
  const unknown = Object.keys(knownGaps).filter((id) => !rules.some((rule) => rule.id === id));
  if (unknown.length > 0) throw new Error(`knownGaps names rules that don't exist here: ${unknown.join(", ")}`);
  describe(name, () => {
    for (const rule of rules) {
      const isApplicable = rule.appliesTo?.(subject) ?? true;
      const gap = Object.hasOwn(knownGaps, rule.id) ? knownGaps[rule.id] : undefined;
      it.skipIf(!isApplicable)(`${rule.id}: ${rule.title}${gap === undefined ? "" : ` (known gap: ${reasonOf(gap)})`}`, async (vitest) => {
        try {
          await checkRule(rule, subject, options, gap);
        } catch (error) {
          // A rule whose optional part is missing is reported as skipped, never as passed.
          if (error instanceof RuleSkipped) return vitest.skip(error.message);
          throw error;
        }
      });
    }
  });
}

/** Checks an UpdateChannel adapter against every UpdateChannel rule. Call it at the top level of a test file. */
export function describeUpdateChannel(name: string, subject: UpdateChannelSubject, options: KitOptions = {}): void {
  describeRules(`UpdateChannel: ${name}`, updateChannelRules, subject, options);
}

/** Checks a PresenceChannel adapter against every PresenceChannel rule. */
export function describePresenceChannel(name: string, subject: PresenceChannelSubject, options: KitOptions = {}): void {
  describeRules(`PresenceChannel: ${name}`, presenceChannelRules, subject, options);
}

/** Checks a DocumentStore adapter against every DocumentStore rule. */
export function describeDocumentStore(name: string, subject: DocumentStoreSubject, options: KitOptions = {}): void {
  describeRules(`DocumentStore: ${name}`, documentStoreRules, subject, options);
}

/** Checks a CommentStore adapter against every CommentStore rule (experimental, like the store). */
export function describeCommentStore(name: string, subject: CommentStoreSubject, options: KitOptions = {}): void {
  describeRules(`CommentStore: ${name}`, commentStoreRules, subject, options);
}

/** Checks a SuggestionDetailsStore adapter against every SuggestionDetailsStore rule (experimental, like the store). */
export function describeSuggestionDetailsStore(name: string, subject: SuggestionDetailsStoreSubject, options: KitOptions = {}): void {
  describeRules(`SuggestionDetailsStore: ${name}`, suggestionDetailsStoreRules, subject, options);
}

/** Checks an AssetStore adapter against every AssetStore rule. The rules about `remove` are skipped when the store has none. */
export function describeAssetStore(name: string, subject: AssetStoreSubject, options: KitOptions = {}): void {
  describeRules(`AssetStore: ${name}`, assetStoreRules, subject, options);
}
