import { isSafeImageUrl, type EditorController, type Inline } from "@molat/engine";
import { CaretMenu, type CaretMenuSetup } from "./caret-menu.ts";
import { blockText, findBlock } from "./doc-reading.ts";
import { define } from "./editor-element.ts";
import { removing, type TypedQuery } from "./editor-text-adapter.ts";
import { escapeHtml } from "./formatting.ts";
import { runEdit } from "./read-only.ts";

/** Someone who can be mentioned. */
export interface Person {
  /** Kept in the document, so the app can tell who was mentioned. */
  readonly id: string;
  /** Their name, shown after the "@". */
  readonly label: string;
  /** A second line in the menu, such as a role or an address. Not kept in the document. */
  readonly description?: string;
  /** The address of a picture. An unsafe one is left out. */
  readonly avatar?: string;
}

/** Everyone who can be mentioned, or a function that finds people for what was typed after the "@". */
export type PeopleSource = readonly Person[] | ((query: string, options: { readonly signal: AbortSignal }) => readonly Person[] | Promise<readonly Person[]>);

const LISTED_PEOPLE = 20;
/** How long typing must pause before people are looked up. */
const LOOKUP_DELAY = 150;
const MAX_LABEL_LENGTH = 200;

/**
 * `<molat-mention-menu>`: typing "@" at the start of a word lists people from `people`, and choosing one puts
 * a mention and a space in place of what was typed. Without `people` it never opens. Point it at the element
 * people type in with `surface`, like the slash menu, which then also offers "Mention someone".
 */
export class MolatMentionMenu extends CaretMenu<Person> {
  protected static override readonly earlyProperties: readonly string[] = ["controller", "surface", "people"];

  protected readonly setup: CaretMenuSetup = {
    trigger: "@",
    queryPattern: /[\p{L}\p{N}\p{M}_\-.'’]/u,
    queryWords: 3,
    maxQueryLength: 60,
    listLabel: "People",
    messages: { empty: "No one found", loading: "Looking for people…", failed: "Couldn't load people." },
  };

  #people: PeopleSource | null = null;
  /** `people` when it is a list, each with the text they are found by. */
  #searchable: readonly { readonly person: Person; readonly text: string }[] = [];
  /** Words typed after an "@" that no one is called by: what follows is text, not a name. */
  #noOne: string | null = null;

  /** Who can be mentioned: an array, or a function that looks them up. Null, the default, turns the menu off. */
  get people(): PeopleSource | null {
    return this.#people;
  }

  set people(people: PeopleSource | null | undefined) {
    const wasListed = Array.isArray(this.#people);
    const before = this.#searchable;
    this.#people = people ?? null;
    this.#searchable = Array.isArray(people) ? readable(people).map((person) => ({ person, text: searchText(person) })) : [];
    // The same people again, as from a component that renders again: an open menu stays as it is.
    if (wasListed && Array.isArray(people) && areSame(before, this.#searchable)) return;
    this.#noOne = null;
    this.refresh();
  }

  override get isOffered(): boolean {
    return this.#people !== null;
  }

  protected override opensFor(query: string): boolean {
    // Another "@", or a shorter text: look again.
    if (this.#noOne !== null && !query.startsWith(this.#noOne)) this.#noOne = null;
    return this.#noOne === null;
  }

  protected find(query: string, signal: AbortSignal): readonly Person[] | Promise<readonly Person[]> {
    const people = this.#people;
    if (typeof people !== "function") return this.#noteNoOne(query, this.#findListed(query));
    return this.#lookUp(people, query, signal);
  }

  protected override staysFor(person: Person, query: string): boolean {
    return fits(searchText(person), folded(query)) > 0;
  }

  protected labelOf(person: Person): string {
    return person.label;
  }

  protected markupOf({ label, description, avatar }: Person): string {
    const picture = avatar && isSafeImageUrl(avatar) ? `<img src="${escapeHtml(avatar)}" alt="" referrerpolicy="no-referrer" />` : "";
    return `
      <ui-trigger-menu-item-icon><span class="molat-avatar">${escapeHtml(initialOf(label))}${picture}</span></ui-trigger-menu-item-icon>
      <span class="molat-person"><span class="molat-slash-menu-label">${escapeHtml(label)}</span>${description ? `<span class="molat-person-description">${escapeHtml(description)}</span>` : ""}</span>`;
  }

  protected insert(controller: EditorController, person: Person, query: TypedQuery): void {
    const activeMarks = controller.activeMarks();
    const marks = activeMarks.length > 0 ? { marks: activeMarks } : {};
    const mention: Inline = { type: "mention", attrs: { id: person.id, label: person.label }, ...marks };
    // The space is already there when the mention goes in before one.
    const isBeforeSpace = blockText(findBlock(controller.doc, query.blockId))[query.end] === " ";
    const content = isBeforeSpace ? [mention] : [mention, { text: " ", ...marks }];
    runEdit(controller, "insertContent", { blocks: [{ id: "mention", type: "paragraph", content }] }, removing(query));
  }

  #findListed(query: string): readonly Person[] {
    const wanted = folded(query);
    return this.#searchable
      .map(({ person, text }) => ({ person, score: fits(text, wanted) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, LISTED_PEOPLE)
      .map(({ person }) => person);
  }

  async #lookUp(people: Extract<PeopleSource, Function>, query: string, signal: AbortSignal): Promise<readonly Person[]> {
    // The first list comes at once; after that, once typing pauses.
    if (query !== "") await new Promise((resolve) => setTimeout(resolve, LOOKUP_DELAY));
    if (signal.aborted) return [];
    const found = readable(await people(query, { signal })).slice(0, LISTED_PEOPLE);
    return signal.aborted ? [] : this.#noteNoOne(query, found);
  }

  /** From the second word on, finding no one means the person has gone on writing. */
  #noteNoOne(query: string, found: readonly Person[]): readonly Person[] {
    if (found.length === 0 && /\s/.test(query)) this.#noOne = query;
    return found;
  }
}

/** The people in an app's answer, leaving out entries without an id or a name. Throws when it isn't a list. */
function readable(answer: unknown): Person[] {
  if (!Array.isArray(answer)) throw new TypeError("people must be an array, or a function that answers with one.");
  return answer.flatMap((entry: Partial<Record<keyof Person, unknown>> | null | undefined) => {
    if (typeof entry?.id !== "string" || entry.id === "" || typeof entry.label !== "string") return [];
    // One line, of a length that can be read.
    const label = entry.label.slice(0, MAX_LABEL_LENGTH).replace(/\p{Cs}/gu, "").replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
    // Nothing, or only characters that don't show.
    if (/^[\s\p{Cf}]*$/u.test(label)) return [];
    return [
      {
        id: entry.id,
        label,
        ...(typeof entry.description === "string" ? { description: entry.description.slice(0, MAX_LABEL_LENGTH) } : {}),
        ...(typeof entry.avatar === "string" ? { avatar: entry.avatar } : {}),
      },
    ];
  });
}

/** Whether two lists hold equal people in the same order. */
function areSame(a: readonly { readonly person: Person }[], b: readonly { readonly person: Person }[]): boolean {
  return a.length === b.length && a.every(({ person }, i) => (["id", "label", "description", "avatar"] as const).every((key) => person[key] === b[i]!.person[key]));
}

/** Letters that aren't a plain letter with an accent, and quotes, as people type them on a keyboard without them. */
const plainSpellings = new Map([["ø", "o"], ["ł", "l"], ["đ", "d"], ["ð", "d"], ["ı", "i"], ["ß", "ss"], ["æ", "ae"], ["œ", "oe"], ["þ", "th"], ["’", "'"], ["‘", "'"], ["ʼ", "'"]]);

/** Text without case or accents, so "jose" finds "José" and "soren" finds "Søren". */
function folded(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[øłđðıßæœþ’‘ʼ]/g, (char) => plainSpellings.get(char)!).trim();
}

function searchText({ label, description }: Person): string {
  return folded(`${label} ${description ?? ""}`);
}

/** How well someone fits what was typed: 0 not at all, best when their name starts with it. */
function fits(text: string, wanted: string): number {
  if (text.startsWith(wanted)) return 3;
  if (text.includes(` ${wanted}`)) return 2;
  return text.includes(wanted) ? 1 : 0;
}

/** The first letter of a name, shown without a picture or until it loads. */
function initialOf(label: string): string {
  return ([...label].find((char) => /[\p{L}\p{N}]/u.test(char)) ?? "@").toUpperCase();
}

define("molat-mention-menu", MolatMentionMenu);

declare global {
  interface HTMLElementTagNameMap {
    "molat-mention-menu": MolatMentionMenu;
  }
}
