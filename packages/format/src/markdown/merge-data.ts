// micromark tokenizes the text of a paragraph into `data` tokens split wherever a construct might
// start (`!`, `&`, `*`, `[`, a line ending, …), then merges each run of adjacent `data` tokens with
// one `events.splice` per run. A paragraph where runs alternate with other tokens (`**b**a! ` over
// and over) pays a full copy of its event list per run: 64 KB took 24 s.
//
// mergeData is a micromark extension that does that same merge as the paragraph is read: before
// any construct is tried at one of those characters, it merges the run of `data` tokens that ends
// there. Only the last few events are touched, so the work is linear, and micromark's own merge at
// the end finds at most one run left. The result is the same token list (test/merge-data.test.ts).

import type { Construct, Event, Extension } from "micromark-util-types";

const isData = (event: Event | undefined): boolean => event?.[1].type === "data";

/** Where the run of `data` events at the end of `events` starts. */
function trailingDataStart(events: readonly Event[]): number {
  let start = events.length;
  while (isData(events[start - 1])) start--;
  return start;
}

const mergeTrailingData: Construct = {
  name: "molatMergeData",
  // micromark ends a run of text at a character only if some construct's `previous` allows it
  // there. This one never asks for a stop, so it changes no boundary; it only runs at the ones the
  // other constructs make.
  previous: () => false,
  tokenize(_effects, ok, nok) {
    // Succeeds without reading anything when two or more `data` tokens end here; resolveTo merges
    // them, and micromark tries the other constructs at this character next.
    return (code) => (this.events.length - trailingDataStart(this.events) >= 4 ? ok(code) : nok(code));
  },
  resolveTo(events) {
    const start = trailingDataStart(events);
    // The same merge micromark's text resolver does: the first token takes the run's end, and the
    // events of the others are dropped.
    events[start]![1].end = events[events.length - 1]![1].end;
    events.length = start + 2;
    return events;
  },
};

/** Every character a text or string construct of the reader's micromark set starts at. */
const textCodes = [-5, -4, -3, 33, 38, 42, 60, 91, 92, 93, 95, 96, 126];
const stringCodes = [38, 92];

/** The extension. List it last, so its construct is tried first at each of those characters. */
export const mergeData: Extension = {
  text: Object.fromEntries(textCodes.map((code) => [code, mergeTrailingData])),
  string: Object.fromEntries(stringCodes.map((code) => [code, mergeTrailingData])),
};
