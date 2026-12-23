import type { EditorChange, EditorController } from "@molat/engine";
import { CaretMenu, isInCode, type CaretMenuSetup } from "./caret-menu.ts";
import { blockText, findBlock } from "./doc-reading.ts";
import { define } from "./editor-element.ts";
import { removing, typedQuery, type TypedQuery } from "./editor-text-adapter.ts";
import type { Emoji } from "./emoji-list.ts";
import { escapeHtml } from "./formatting.ts";
import { canEdit, runEdit } from "./read-only.ts";

type EmojiModule = typeof import("./emoji-list.ts");

const LISTED_EMOJI = 24;
const MAX_NAME_LENGTH = 48;

let loaded: EmojiModule | null = null;
let loading: Promise<EmojiModule> | null = null;

/** Loads the list of emoji once; a failed load is tried again the next time. */
function loadEmoji(): Promise<EmojiModule> {
  loading ??= import("./emoji-list.ts").then(
    (module) => (loaded = module),
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

/** A whole ":name:" at the start of a word, right before the caret. */
const writtenName = new RegExp(`(?:^|[\\s([{"'\\uFFFC])(:([a-z0-9_+-]{1,${MAX_NAME_LENGTH}}):)$`, "i");

/**
 * `<molat-emoji-menu>`: typing ":" and two letters at the start of a word lists the emoji that match, and
 * choosing one puts it in as plain text. ":smile:" written in full becomes the emoji too. Neither happens
 * in code. Point it at the element people type in with `surface`, like the slash menu, which then also
 * offers "Emoji". The list of emoji loads the first time it's needed.
 */
export class MolatEmojiMenu extends CaretMenu<Emoji> {
  protected readonly setup: CaretMenuSetup = {
    trigger: ":",
    queryPattern: /[a-z0-9_+-]/i,
    maxQueryLength: MAX_NAME_LENGTH,
    listLabel: "Emoji",
    messages: { empty: "No matching emoji", loading: "Loading emoji…", failed: "Couldn't load the emoji." },
  };

  protected override opensFor(query: string): boolean {
    return /^[a-z]{2}/i.test(query);
  }

  protected find(query: string): readonly Emoji[] | Promise<readonly Emoji[]> {
    return loaded ? loaded.findEmoji(query, LISTED_EMOJI) : loadEmoji().then((module) => module.findEmoji(query, LISTED_EMOJI));
  }

  protected labelOf(emoji: Emoji): string {
    return emoji.name.replaceAll("_", " ");
  }

  protected markupOf(emoji: Emoji): string {
    return `<ui-trigger-menu-item-icon><span class="molat-emoji">${escapeHtml(emoji.text)}</span></ui-trigger-menu-item-icon><span class="molat-slash-menu-label">:${escapeHtml(emoji.name)}:</span>`;
  }

  protected insert(controller: EditorController, emoji: Emoji, query: TypedQuery): void {
    // With the marks of what was typed: once that is gone, the text beside it may have others.
    const marks = controller.activeMarks();
    runEdit(controller, "insertContent", { blocks: [{ id: "emoji", type: "paragraph", content: [{ text: emoji.text, ...(marks.length > 0 ? { marks } : {}) }] }] }, removing(query));
  }

  protected override update(controller: EditorController, change?: EditorChange): void {
    super.update(controller, change);
    if (change) this.#convertWrittenName(controller, change);
  }

  /** Turns ":smile:" into its emoji when its last colon is typed. Undo gives the text back, and leaves it. */
  #convertWrittenName(controller: EditorController, { transaction, actor }: EditorChange): void {
    const op = transaction.ops.at(-1);
    if (op?.type !== "insert_inline" || op.inlines.length !== 1 || !("text" in op.inlines[0]!) || op.inlines[0].text !== ":") return;
    if (actor.kind !== controller.actor.kind || actor.id !== controller.actor.id) return;
    // Something to redo means this colon came back with an undo or a redo.
    if (canEdit(controller, "redo") || isInCode(controller)) return;
    const written = writtenNameAtCaret(controller);
    if (!written) return;
    const convert = (module: EmojiModule) => {
      const emoji = module.emojiNamed(written.name);
      const now = writtenNameAtCaret(controller);
      if (emoji && now?.query.blockId === written.query.blockId && now.query.start === written.query.start && now.name === written.name) this.insert(controller, emoji, now.query);
    };
    if (loaded) convert(loaded);
    else void loadEmoji().then((module) => this.controller === controller && convert(module), () => {});
  }
}

/** The ":name:" right before the caret, if there is one. */
function writtenNameAtCaret(controller: EditorController): { readonly name: string; readonly query: TypedQuery } | null {
  const selection = controller.selection;
  if (selection.kind !== "text" || selection.anchor.blockId !== selection.head.blockId || selection.anchor.offset !== selection.head.offset) return null;
  const end = selection.head.offset;
  // Room for the longest name, its colons and the character before them.
  const start = Math.max(0, end - MAX_NAME_LENGTH - 3);
  const match = writtenName.exec(blockText(findBlock(controller.doc, selection.head.blockId)).slice(start, end));
  if (!match) return null;
  const query = typedQuery(controller, { start: end - match[1]!.length, end });
  return query ? { name: match[2]!, query } : null;
}

define("molat-emoji-menu", MolatEmojiMenu);

declare global {
  interface HTMLElementTagNameMap {
    "molat-emoji-menu": MolatEmojiMenu;
  }
}
