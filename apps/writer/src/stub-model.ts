// The demo model: needs no key, sends nothing anywhere, and answers the same way every time. It is what
// the app uses when no key is set, and what the tests run against. No DOM.
import { deriveSkillMarkdown } from "./brand-voice.ts";
import type { CheckKind } from "./check-result.ts";
import type { Skill } from "./skill.ts";
import type { Tone, WriterModel, WriterTask } from "./writer-model.ts";

export const stubModelName = "demo-stub";

/** A canned multi-section draft. It holds the slips the canned check below finds. */
export const stubDraft = [
  "## Why we built offline sync",
  "",
  "In order to keep writing on a plane, a train or a bad connection, your editor has to utilize a local copy of every document. Today, there is many teams who lose work when the network drops.",
  "",
  "## How it works",
  "",
  "Every change is saved on the device first and merged with the server when the connection comes back. Merges are really fast, and a lot of edits never conflict at all.",
  "",
  "- Edits are stored locally as they happen",
  "- Changes from other people are merged by block",
  "- Conflicts are shown as suggestions, never silently dropped",
  "",
  "## What you get",
  "",
  "Open any document without a connection. Your changes is never lost, and every one is attributed to who made it.",
  "",
  "## Try it",
  "",
  "Update to the latest version and turn on offline mode in settings.",
  "",
].join("\n");

interface StubFix {
  readonly find: string;
  readonly replace: string;
  readonly reason: string;
  readonly kind: CheckKind;
  readonly alternatives: readonly string[];
}

/** What the canned check looks for, in any block of the document it is shown. */
export const stubFixes: readonly StubFix[] = [
  { find: "In order to", replace: "To", reason: "Two words shorter, same meaning.", kind: "shorter", alternatives: ["So that you can", "If you want to"] },
  { find: "utilize", replace: "use", reason: "The plain word is easier to read.", kind: "clearer", alternatives: ["keep", "work from"] },
  { find: "there is many teams", replace: "there are many teams", reason: "\"Teams\" is plural, so the verb is too.", kind: "grammar", alternatives: ["many teams"] },
  { find: "really fast", replace: "near-instant", reason: "A precise word beats \"really\" plus an adjective.", kind: "stronger", alternatives: ["quick", "immediate"] },
  { find: "a lot of edits", replace: "most edits", reason: "Says how many, instead of \"a lot\".", kind: "specific", alternatives: ["nearly every edit", "the vast majority of edits"] },
  { find: "Your changes is never lost", replace: "Your changes are never lost", reason: "Subject and verb disagree.", kind: "grammar", alternatives: ["Nothing you change is lost"] },
];

const [inOrderTo, utilizeUse, thereIsMany, reallyFast, aLotOf, changesIs] = stubFixes as [StubFix, StubFix, StubFix, StubFix, StubFix, StubFix];
const withWording = (fix: StubFix, replace: string, alternatives: readonly string[], reason: string): StubFix => ({ ...fix, replace, alternatives, reason });

/** How the demo model writes under a built-in skill: the slips it finds, a closing line for a draft, and how a rewrite opens. */
interface StubStyle {
  readonly fixes: readonly StubFix[];
  readonly closing: string;
  readonly rewriteLead: string;
}

const builtInStyles: Readonly<Record<string, StubStyle>> = Object.assign(Object.create(null) as Record<string, StubStyle>, {
  "Plain English": {
    fixes: [inOrderTo, utilizeUse, thereIsMany, withWording(reallyFast, "quick", ["fast", "speedy"], "A short, common word."), aLotOf, changesIs],
    closing: "In short: your work is saved on your device first, and shared when you are back online.",
    rewriteLead: "In plain words, ",
  },
  "Technical docs": {
    fixes: [inOrderTo, utilizeUse, thereIsMany, withWording(reallyFast, "low-latency", ["fast to apply", "applied immediately"], "Names the property a developer cares about."), aLotOf, changesIs],
    closing: "See also: the sync reference for the merge API.",
    rewriteLead: "Specifically, ",
  },
  "Punchy marketing": {
    fixes: [inOrderTo, utilizeUse, thereIsMany, withWording(reallyFast, "blazing", ["lightning-quick", "instant"], "A vivid word sells the benefit."), aLotOf, changesIs],
    closing: "Offline-first. Zero lost work. Try it now.",
    rewriteLead: "Bottom line: ",
  },
  Academic: {
    fixes: [
      withWording(utilizeUse, "employ", ["make use of", "apply"], "A more formal register."),
      thereIsMany,
      withWording(reallyFast, "rapid", ["swift", "prompt"], "Formal and precise."),
      withWording(aLotOf, "a substantial proportion of edits", ["a large share of edits", "the majority of edits"], "A formal quantity."),
      changesIs,
    ],
    closing: "In summary, local-first persistence reduces data loss under intermittent connectivity.",
    rewriteLead: "In other words, ",
  },
});

/** A skill the demo model has no special style for (one the person added) still shows: the base fixes, and its name in the closing line. */
function styleOf(skill: Skill): StubStyle {
  const known = builtInStyles[skill.name];
  if (known) return known;
  // A skill learned from a sample (brand-voice.ts) says how long its sentences run and which words it prefers: the closing line follows it.
  const length = /about (\d{1,4}) words per sentence/.exec(skill.body)?.[1];
  const words = /^- Prefer these words: ([^\n]{1,200})\.$/m.exec(skill.body)?.[1];
  const learned = length === undefined ? "" : ` Sentences stay near ${length} words${words === undefined ? "" : `, favouring ${words}`}.`;
  return { fixes: stubFixes, closing: `Written to the "${skill.name}" guide.${learned}`, rewriteLead: "Put simply, " };
}

const blockIdOfLine = /<!--\s*b:(?:[A-Za-z0-9_-]+\/)*([A-Za-z0-9_-]+)(?:\s+suggestion[^<>]*)?\s*-->\s*$/;

/** The canned check: every known slip found once in a block of the Markdown it is shown, as the JSON answer a model gives. With skills, each skill's slips and wording; the edit names the skill. */
export function stubCheckAnswer(markdown: string, skills: readonly Skill[] = []): string {
  const fixes: { fix: StubFix; skill?: string }[] = [];
  if (skills.length === 0) for (const fix of stubFixes) fixes.push({ fix });
  for (const skill of skills) {
    for (const fix of styleOf(skill).fixes) if (!fixes.some((known) => known.fix.find === fix.find)) fixes.push({ fix, skill: skill.name });
  }
  const edits: unknown[] = [];
  for (const line of markdown.split("\n")) {
    const id = blockIdOfLine.exec(line)?.[1];
    if (!id) continue;
    for (const { fix, skill } of fixes) {
      if (line.includes(fix.find)) edits.push({ blockId: id, ...fix, ...(skill !== undefined ? { skill } : {}) });
    }
  }
  return JSON.stringify({ edits });
}

/** The canned draft, with a closing paragraph for each skill that is on. */
export function stubDraftFor(skills: readonly Skill[] = []): string {
  return stubDraft + skills.map((skill) => `\n${styleOf(skill).closing}\n`).join("");
}

function firstSentence(text: string): string {
  const match = /^.*?[.!?](?=\s|$)/.exec(text.trim());
  if (match && match[0].length < text.trim().length) return match[0];
  const words = text.trim().split(/\s+/);
  return words.length > 8 ? `${words.slice(0, 8).join(" ")}.` : text.trim();
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function commandAnswer(task: Extract<WriterTask, { kind: "command" }>): string {
  const text = task.text.trim();
  if (task.command === "shorten") return firstSentence(text);
  if (task.command === "rewrite") return `${task.skills?.[0] ? styleOf(task.skills[0]).rewriteLead : "Put simply, "}${lowerFirst(text)}`;
  if (task.command === "expand") return "In practice, this means a writer never waits for the network: every edit lands on the device first, and the sync catches up when the connection returns.\n\nEach block keeps its own history, so catching up never overwrites what someone else wrote.\n\n";
  return "Next, we will cover how to turn offline mode on for a whole team.\n\n";
}

const toneLeads: Readonly<Record<Tone, string>> = { friendly: "Good news: ", formal: "Please note that ", confident: "Without a doubt, ", direct: "In short: " };

/** The points in Markdown text: the items of a list, the rows of a table, and the sentences of everything else. */
function pointsOf(markdown: string): string[] {
  return markdown.split("\n").flatMap((line) => {
    const text = line.replace(/<!--.*$/, "").replace(/^[\s>]*(?:#{1,6} |[-*+] (?:\[[ xX]\] )?|\d{1,9}[.)] )?/, "").trim();
    if (/^[|:\s-]*$/.test(text)) return [];
    if (text.startsWith("|")) return [text.split("|").map((cell) => cell.trim()).filter((cell) => cell !== "").join(": ")];
    return text.split(/(?<=[.!?]) /).map((sentence) => sentence.trim()).filter((sentence) => sentence !== "");
  });
}

function convertedAnswer({ to, markdown }: Extract<WriterTask, { kind: "convert" }>): string {
  const points = pointsOf(markdown);
  if (to === "list") return points.map((point) => `- ${point}\n`).join("");
  return `| No. | Point |\n| --- | --- |\n${points.map((point, index) => `| ${index + 1} | ${point.replace(/(?<!\\)\|/g, "\\|")} |\n`).join("")}`;
}

/** A section for each top-level point of the outline, with the points under it as a list. */
export function stubOutlineDraft(outline: string, skills: readonly Skill[] = []): string {
  const lines = outline.split("\n").filter((line) => line.trim() !== "");
  const isHeading = lines.some((line) => line.startsWith("#"));
  const sections: string[] = [];
  for (const line of lines) {
    const text = line.replace(/^\s*(?:#{1,6} |[-*+] |\d{1,9}[.)] )?/, "").trim();
    if (text === "") continue;
    const isPoint = sections.length > 0 && (isHeading ? !line.startsWith("#") : /^\s/.test(line));
    sections.push(isPoint ? `- ${text}\n` : `\n## ${text}\n\nIn this section, we look at ${lowerFirst(text)}.\n\n`);
  }
  return sections.join("").trimStart() + skills.map((skill) => `\n${styleOf(skill).closing}\n`).join("");
}

function answerFor(task: WriterTask): string {
  if (task.kind === "learn") return deriveSkillMarkdown(task.sample);
  if (task.kind === "draft") return stubDraftFor(task.skills);
  if (task.kind === "outline") return stubOutlineDraft(task.outline, task.skills);
  if (task.kind === "tone") return `${toneLeads[task.tone]}${lowerFirst(task.text.trim())}`;
  if (task.kind === "convert") return convertedAnswer(task);
  if (task.kind === "check") return stubCheckAnswer(task.markdown, task.skills);
  return commandAnswer(task);
}

function wait(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (milliseconds <= 0 || signal?.aborted) return resolve();
    const timer = setTimeout(resolve, milliseconds);
    signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });
}

/**
 * The demo model. It writes in small pieces, `pieceDelayMs` apart, so a draft takes a few seconds and
 * the person can keep typing while it arrives.
 */
export function createStubModel(options: { readonly pieceDelayMs?: number; readonly pieceChars?: number } = {}): WriterModel {
  const delay = options.pieceDelayMs ?? 25;
  const size = Math.max(1, options.pieceChars ?? 12);
  return {
    name: stubModelName,
    isDemo: true,
    async *run(task, signal) {
      const answer = answerFor(task);
      for (let at = 0; at < answer.length; at += size) {
        if (signal?.aborted) return;
        yield answer.slice(at, at + size);
        await wait(delay, signal);
      }
    },
  };
}
