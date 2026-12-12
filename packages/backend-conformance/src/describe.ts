// Registers the rules as Vitest tests, one test per rule.
import { describe, it } from "vitest";
import { documentStoreRules } from "./document-store-rules.ts";
import { presenceChannelRules } from "./presence-channel-rules.ts";
import type { DocumentStoreSubject, PresenceChannelSubject, Rule, RuleContext, UpdateChannelSubject } from "./subject.ts";
import { seededRandom } from "./support.ts";
import { updateChannelRules } from "./update-channel-rules.ts";

export interface KitOptions {
  /** How long any one backend call may take, in ms. Default 2000. */
  timeoutMs?: number;
  /** Seed for the random edits and delays. Default 1; a failure message names the seed to repeat it. */
  seed?: number;
}

let documentCount = 0;

/** The context one rule runs with: fresh document ids, the timeout and a seeded random source. */
export function ruleContext(ruleId: string, options: KitOptions = {}): RuleContext {
  const run = Math.random().toString(36).slice(2, 8);
  return {
    documentId: () => `conformance-${ruleId}-${run}-${++documentCount}`,
    timeoutMs: options.timeoutMs ?? 2000,
    random: seededRandom(options.seed ?? 1),
  };
}

function describeRules<Subject>(name: string, rules: readonly Rule<Subject>[], subject: Subject, options: KitOptions): void {
  describe(name, () => {
    for (const rule of rules) {
      const isApplicable = rule.appliesTo?.(subject) ?? true;
      it.skipIf(!isApplicable)(`${rule.id}: ${rule.title}`, async () => {
        try {
          await rule.check(subject, ruleContext(rule.id, options));
        } catch (error) {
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
