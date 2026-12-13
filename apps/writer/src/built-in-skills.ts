// The skills that ship with Molat Writer, each a whole SKILL.md-shaped file. They are read by the same
// parser as a skill a person adds, so they get no special trust. No DOM.
import { parseSkill } from "./skill.ts";
import type { Skill } from "./skill.ts";

export const builtInSkillFiles: readonly string[] = [
  `---
name: Plain English
description: Short words, short sentences, one idea at a time, for readers who are not experts.
---

# Plain English

Write so a busy reader gets it on the first read.

## Do

- Prefer the short, common word (use, not utilize; to, not in order to).
- Keep sentences under about 20 words. Put one idea in each.
- Use active verbs and name who does what.
- Explain a term the first time it appears.

## Don't

- Don't stack adjectives or use filler such as "really" and "a lot of".
- Don't hide the point behind a long introduction.

## Examples

Before: In order to utilize the feature, one must first enable it.
After: To use the feature, turn it on first.

Before: Merges are really fast.
After: Merges are quick.
`,
  `---
name: Technical docs
description: Precise, scannable documentation for developers: exact terms, imperative steps, no marketing.
---

# Technical docs

Write documentation a developer can act on without asking a question.

## Do

- Use the exact name of every function, option and file, the same way each time.
- Write steps in the imperative ("Run the migration"), one action per step.
- Say what happens, and what the reader should see when it worked.
- State limits and defaults as numbers.

## Don't

- Don't use vague speed or size words ("really fast", "a lot of"). Give a figure or say "low latency".
- Don't promise what the code does not do.

## Examples

Before: The sync is really fast and handles a lot of edits.
After: Sync is low-latency and handles most edits without a conflict.
`,
  `---
name: Punchy marketing
description: Short, vivid lines with strong verbs and a clear benefit, for launch posts and landing pages.
---

# Punchy marketing

Lead with what the reader gets. Make every line earn its place.

## Do

- Use strong verbs and concrete nouns.
- Cut every word that does not push the benefit.
- Mix short lines with one longer one for rhythm.
- End with one clear next step.

## Don't

- Don't use jargon, hedging or passive voice.
- Don't promise what the product cannot show.

## Examples

Before: Merges are really fast.
After: Merges land in a blink.

Before: In order to keep writing on a plane, you need a local copy.
After: To keep writing at 30,000 feet, keep a local copy.
`,
  `---
name: Academic
description: Formal, careful prose: hedged claims, precise terms, third person, no contractions or slang.
---

# Academic

Write in a measured, formal register that a reviewer would accept.

## Do

- Use precise, formal terms (employ, substantial, rapid) and the third person.
- Qualify claims you cannot prove ("suggests", "is likely to").
- Keep subjects and verbs in agreement and tenses consistent.
- State a claim, then its support.

## Don't

- Don't use contractions, slang or exclamation marks.
- Don't use vague quantities such as "a lot of".

## Examples

Before: A lot of edits never conflict.
After: A substantial proportion of edits do not conflict.

Before: Merges are really fast.
After: Merges are rapid.
`,
];

/** The built-in skills, read by the skill parser. A file that failed to read would be a bug a test catches. */
export const builtInSkills: readonly Skill[] = builtInSkillFiles.flatMap((file) => {
  const parsed = parseSkill(file);
  return parsed.ok ? [parsed.value] : [];
});
