// Keeps half a sentence out of the text: a suggestion the agent is still writing can't be accepted yet, and
// accepting or rejecting several at once leaves it alone. Rejecting it by itself works, and stops it. No DOM.
import { fail } from "@molat/engine";
import type { Editor, Result } from "@molat/engine";

export interface UnfinishedSuggestions {
  /** The editor to give to the page: what accepts and rejects through it goes by what is finished. */
  readonly editor: Editor;
  /** Notes that suggestions are being written: `ids` gives those there are by now. Call the result when the writing is over. */
  startWriting(ids: () => readonly string[]): () => void;
}

/** The suggestions a command accepts or rejects, or null for any other command. */
function reviewedBy(command: string, args: Readonly<Record<string, unknown>> | undefined): readonly unknown[] | null {
  if (command === "acceptSuggestion" || command === "rejectSuggestion") return [args?.suggestion];
  if (command !== "acceptSuggestions" && command !== "rejectSuggestions") return null;
  return Array.isArray(args?.suggestions) ? args.suggestions : null;
}

/** `onLeft` hears, in words for the person, that a suggestion was left because it is still being written. */
export function createUnfinishedSuggestions(own: Editor, onLeft: (message: string) => void): UnfinishedSuggestions {
  const writing = new Set<() => readonly string[]>();

  /** What is left of a command's suggestions without the unfinished ones, or null when it may run as it is. */
  function finishedOf(command: string, args: Readonly<Record<string, unknown>> | undefined): readonly unknown[] | null {
    const reviewed = reviewedBy(command, args);
    if (!reviewed || writing.size === 0 || (command.startsWith("reject") && reviewed.length === 1)) return null;
    const unfinished = new Set<unknown>([...writing].flatMap((ids) => ids()));
    const finished = reviewed.filter((id) => !unfinished.has(id));
    return finished.length === reviewed.length ? null : finished;
  }

  const editor: Editor = Object.create(own, {
    can: {
      value: (...[command, args]: Parameters<Editor["can"]>): boolean => {
        const finished = finishedOf(command, args);
        return finished ? finished.length > 0 && own.can(command, { ...args, suggestions: finished }) : own.can(command, args);
      },
    },
    run: {
      value: (...[command, args, options]: Parameters<Editor["run"]>): Result => {
        const finished = finishedOf(command, args);
        if (!finished) return own.run(command, args, options);
        if (finished.length === 0) {
          const message = "The agent is still writing this suggestion. Accept it when it is done.";
          onLeft(message);
          return fail("suggestion_unfinished", message);
        }
        const result = own.run(command, { ...args, suggestions: finished }, options);
        if (result.ok) onLeft(`${command.startsWith("accept") ? "Accepted" : "Rejected"} the finished suggestions. The one the agent is still writing is left.`);
        return result;
      },
    },
  });

  return {
    editor,
    startWriting(ids) {
      writing.add(ids);
      return () => void writing.delete(ids);
    },
  };
}
