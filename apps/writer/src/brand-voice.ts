// A brand voice learned from a sample of the person's own writing. The demo model derives a small skill from the
// sample's numbers (how long its sentences are, which words it leans on); a real model is asked to write one. Either
// way the result is skill text that goes through `parseSkill` and the preview like any other skill. No DOM.
import { fail, ok } from "@molat/engine";
import type { Result } from "@molat/engine";
import { hasUnsafeCharacter, truncateUnits } from "./plain-text.ts";
import { parseSkill, skillLimits } from "./skill.ts";
import type { Skill } from "./skill.ts";
import { collectAnswer } from "./writer-model.ts";
import type { WriterModel } from "./writer-model.ts";

export const brandVoiceLimits = {
  /** Characters of a sample. The same as a whole skill file. */
  maxSampleChars: 32_768,
  /** Words a sample needs before there is anything to learn from. */
  minSampleWords: 30,
  maxPreferredWords: 6,
} as const;

/** A sample ready to learn from: line breaks normalised and trimmed. Refused when too long, too short or not plain text. */
export function checkSample(source: string): Result<string> {
  if (typeof source !== "string") return fail("invalid_sample", "The sample is not text.", "Paste some of your writing.");
  if (source.length > brandVoiceLimits.maxSampleChars) return fail("sample_too_large", `A sample can be at most ${brandVoiceLimits.maxSampleChars} characters.`, "Paste a shorter part of it.");
  const text = source.replace(/^﻿/, "").replace(/\r\n?/g, "\n").trim();
  if (hasUnsafeCharacter(text, true)) return fail("invalid_text", "The sample holds control characters or broken text.", "Paste plain text.");
  if (countWords(text) < brandVoiceLimits.minSampleWords) return fail("sample_too_short", `A sample needs at least ${brandVoiceLimits.minSampleWords} words to learn a voice from.`, "Paste a longer piece of your writing.");
  return ok(text);
}

const wordPattern = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu;
const sentencePattern = /[^.!?\n]+[.!?]*/g;

function countWords(text: string): number {
  let count = 0;
  for (const _ of text.matchAll(wordPattern)) count++;
  return count;
}

const commonWords = new Set(
  ("about after again also because been before being between could does doing during each from have having here into just like made make many more most much must only other over really same should some such than that their them then there these they this those through very want were what when where which while will with would your yours our ours you the and for are but not can its it's was how who why").split(" "),
);

/**
 * A skill, as Markdown, derived from a sample by counting: how long its sentences run, and the words it
 * uses most. The same sample gives the same skill. Work is linear in the sample, which is capped.
 */
export function deriveSkillMarkdown(sample: string): string {
  const sentences = [...sample.matchAll(sentencePattern)].map((match) => match[0].replace(/\s+/g, " ").trim()).filter((sentence) => countWords(sentence) > 0);
  const counts = new Map<string, number>();
  let totalWords = 0;
  let longest = "";
  let longestWords = 0;
  for (const sentence of sentences) {
    const words = [...sentence.matchAll(wordPattern)].map((match) => match[0].toLowerCase());
    totalWords += words.length;
    if (words.length > longestWords) {
      longestWords = words.length;
      longest = sentence;
    }
    for (const word of words) if (word.length >= 5 && word.length <= 30 && !commonWords.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  const target = Math.max(1, Math.round(totalWords / Math.max(1, sentences.length)));
  // Most used first; ties in the order they first appeared (a Map keeps that order and the sort is stable).
  const preferred = [...counts].sort((a, b) => b[1] - a[1]).slice(0, brandVoiceLimits.maxPreferredWords).map(([word]) => word);
  const cut = (text: string, words: number) => {
    const parts = text.split(" ");
    return parts.length <= words ? text : `${parts.slice(0, words).join(" ").replace(/[,;:]+$/, "")}.`;
  };
  // The example pair quotes a sentence: a sample with no full stops would otherwise be quoted whole.
  const clip = (text: string) => (text.length > 200 ? `${truncateUnits(text, 200).replace(/\s+\S*$/, "")}…` : text);
  const before = clip(longest);
  const after = clip(cut(longest, target));
  const lines = [
    "---",
    "name: Brand voice (from your sample)",
    `description: Sentences of about ${target} words${preferred.length > 0 ? `, leaning on ${preferred.slice(0, 3).join(", ")}` : ""}.`,
    "---",
    "",
    "# Brand voice",
    "",
    "Write the way the sample reads. This guide was worked out from its numbers: no more is claimed than that.",
    "",
    "## Do",
    "",
    `- Aim for about ${target} words per sentence.`,
    preferred.length > 0 ? `- Prefer these words: ${preferred.join(", ")}.` : "- Keep to plain, familiar words.",
    "- Keep the order and the tone of the sample.",
    "",
    "## Don't",
    "",
    `- Don't let a sentence run past ${target * 2} words.`,
    "- Don't add words the sample would not use.",
    "",
    "## Before and after",
    "",
    `Before: ${before}`,
    `After: ${after}`,
    "",
  ];
  return lines.join("\n");
}

/** A model's answer, without a code fence around it. */
export function unfenced(answer: string): string {
  const trimmed = answer.trim();
  if (!trimmed.startsWith("```") || !trimmed.endsWith("\n```")) return trimmed;
  const firstBreak = trimmed.indexOf("\n");
  return firstBreak === -1 || firstBreak >= trimmed.length - 4 ? trimmed : trimmed.slice(firstBreak + 1, trimmed.length - 4);
}

/**
 * Asks `model` for a skill that captures the sample's voice. The answer is untrusted: it is cut to the size of a
 * skill file and read by `parseSkill`, so a skill made this way meets the same rules as one from a file.
 */
export async function learnSkill(model: WriterModel, source: string, signal?: AbortSignal): Promise<Result<Skill>> {
  const sample = checkSample(source);
  if (!sample.ok) return sample;
  let answer: string;
  try {
    answer = await collectAnswer(model.run({ kind: "learn", sample: sample.value }, signal), skillLimits.maxChars);
  } catch (error) {
    if (signal?.aborted) return fail("cancelled", "Cancelled.");
    const isTooLong = error instanceof Error && /longer than/.test(error.message);
    return fail("learn_failed", isTooLong ? "The model wrote a skill that is too long to install." : "The model could not write a skill from the sample.", "Try again, or use the demo model.");
  }
  if (signal?.aborted) return fail("cancelled", "Cancelled.");
  const parsed = parseSkill(unfenced(answer));
  return parsed.ok ? parsed : fail(parsed.error.code, `The model's skill was not usable: ${parsed.error.message}`, "Try again.");
}
