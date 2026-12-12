// Registers the rules as Vitest tests, one test per rule.
import { describe, it } from "vitest";
import { documentStoreRules } from "./document-store-rules.ts";
import { presenceChannelRules } from "./presence-channel-rules.ts";
import { defaultSettleMs, type DocumentStoreSubject, type PresenceChannelSubject, type Rule, type RuleContext, type UpdateChannelSubject } from "./subject.ts";
import { RuleSkipped, seededRandom } from "./support.ts";
import { updateChannelRules } from "./update-channel-rules.ts";

export interface KitOptions {
  /** How long any one backend call may take, in ms. Default 2000; raise it for a backend over a real network. */
  timeoutMs?: number;
  /** Seed for the random edits and delays. Default 1; a failure message names the seed to repeat it. */
  seed?: number;
  /**
   * Rules the backend is known to break today, by rule id, each with the reason or the issue that tracks it. They run
   * as expected failures: once the backend keeps one, its test fails until the entry is removed.
   */
  knownGaps?: Readonly<Record<string, string>>;
}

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

function describeRules<Subject extends { readonly settleMs?: number }>(name: string, rules: readonly Rule<Subject>[], subject: Subject, options: KitOptions): void {
  const unknown = Object.keys(options.knownGaps ?? {}).filter((id) => !rules.some((rule) => rule.id === id));
  if (unknown.length > 0) throw new Error(`knownGaps names rules that don't exist here: ${unknown.join(", ")}`);
  describe(name, () => {
    for (const rule of rules) {
      const isApplicable = rule.appliesTo?.(subject) ?? true;
      const gap = options.knownGaps && Object.hasOwn(options.knownGaps, rule.id) ? options.knownGaps[rule.id] : undefined;
      const test = gap === undefined ? it.skipIf(!isApplicable) : it.skipIf(!isApplicable).fails;
      test(`${rule.id}: ${rule.title}${gap === undefined ? "" : ` (known gap: ${gap})`}`, async (vitest) => {
        try {
          await rule.check(subject, ruleContext(rule.id, options, subject));
        } catch (error) {
          // A rule whose optional part is missing is reported as skipped, never as passed.
          if (error instanceof RuleSkipped) return vitest.skip(error.message);
          if (error instanceof Error) error.message += ` (rule ${rule.id}, seed ${options.seed ?? 1})`;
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
