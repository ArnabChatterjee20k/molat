// Callouts: blocks set apart from the text, each with a tone that says what for.
import type { Attrs } from "./model.ts";

/** The tones of a callout, and what each is called on screen and in exports. The names are GitHub's alerts. */
export const calloutTones = Object.freeze({ note: "Note", tip: "Tip", important: "Important", warning: "Warning", caution: "Caution" });
export type CalloutTone = keyof typeof calloutTones;

export function isCalloutTone(value: unknown): value is CalloutTone {
  return typeof value === "string" && Object.hasOwn(calloutTones, value);
}

/** The tone a callout is shown with. One without a tone, or with a tone from a newer version, shows as a note. */
export function calloutTone(attrs: Attrs | undefined): CalloutTone {
  const tone = attrs && Object.hasOwn(attrs, "tone") ? attrs.tone : undefined;
  return isCalloutTone(tone) ? tone : "note";
}
