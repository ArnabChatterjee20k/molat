import type { Actor } from "../src/index.ts";

/**
 * What undo and redo should do to one paragraph's text, for any number of actors.
 *
 * Every typed character keeps its identity and its place in one order for good. Removing it only
 * hides it, so undoing a removal shows it again and undoing an insertion hides it. Text typed
 * where hidden characters sit goes after all of them. Nothing here is mapped through later edits,
 * which is what makes it a check on the engine, which has to do that.
 */
export class TextModel {
  /** Every character there ever was, in order. */
  private readonly chars: ModelChar[] = [];
  private readonly stacks = new Map<string, { undo: ModelStep[]; redo: ModelStep[] }>();

  constructor(text: string) {
    for (const char of text) this.chars.push({ char, isShown: true });
  }

  get text(): string {
    return this.chars.filter((c) => c.isShown).map((c) => c.char).join("");
  }

  /** One undo step of an actor's: at an offset, removes some text and types some in its place. */
  replace(actor: Actor, offset: number, length: number, text: string): void {
    const step: ModelStep = [];
    if (length > 0) {
      const removed = this.chars.filter((c) => c.isShown).slice(offset, offset + length);
      for (const c of removed) c.isShown = false;
      step.push({ chars: removed, shows: false });
    }
    if (text) {
      const next = this.chars.filter((c) => c.isShown)[offset];
      const typed = [...text].map((char) => ({ char, isShown: true }));
      this.chars.splice(next ? this.chars.indexOf(next) : this.chars.length, 0, ...typed);
      step.push({ chars: typed, shows: true });
    }
    const stacks = this.stacksOf(actor);
    stacks.undo.push(step);
    stacks.redo = [];
  }

  canReplay(actor: Actor, mode: "undo" | "redo"): boolean {
    return this.stacksOf(actor)[mode].length > 0;
  }

  /**
   * Undoes or redoes the actor's last step, as far as it still stands. False, with the step
   * dropped, when nothing of it is left: every character is already as the replay would make it.
   */
  replay(actor: Actor, mode: "undo" | "redo"): boolean {
    const stacks = this.stacksOf(actor);
    const step = stacks[mode].pop()!;
    const reverted: ModelStep = [];
    for (const { chars, shows } of [...step].reverse()) {
      const changed = chars.filter((c) => c.isShown === shows);
      for (const c of changed) c.isShown = !shows;
      if (changed.length > 0) reverted.push({ chars: changed, shows: !shows });
    }
    if (reverted.length === 0) return false;
    stacks[mode === "undo" ? "redo" : "undo"].push(reverted);
    return true;
  }

  private stacksOf(actor: Actor): { undo: ModelStep[]; redo: ModelStep[] } {
    let stacks = this.stacks.get(actor.id);
    if (!stacks) this.stacks.set(actor.id, (stacks = { undo: [], redo: [] }));
    return stacks;
  }
}

interface ModelChar {
  readonly char: string;
  isShown: boolean;
}

/** What each edit of a step did to which characters, in the order it did them. */
type ModelStep = { readonly chars: readonly ModelChar[]; readonly shows: boolean }[];
