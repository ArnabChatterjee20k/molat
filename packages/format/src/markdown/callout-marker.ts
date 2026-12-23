// A callout is a block quote whose first line names its tone, as GitHub's alerts are written: `> [!WARNING]`.
import { isCalloutTone, type CalloutTone } from "@molat/engine";

const markerLine = /^\[!([A-Za-z]{1,16})\][ \t]*(?:\n|$)/;

/** The tone the first line of a quote's first paragraph names, and that line's length with its line ending; null when it names none. */
export function readCalloutMarker(text: string): { readonly tone: CalloutTone; readonly length: number } | null {
  const match = markerLine.exec(text);
  const tone = match?.[1]!.toLowerCase();
  return match && isCalloutTone(tone) ? { tone, length: match[0].length } : null;
}

export function calloutMarker(tone: CalloutTone): string {
  return `[!${tone.toUpperCase()}]`;
}
