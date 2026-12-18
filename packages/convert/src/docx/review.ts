// Comments and tracked changes in WordprocessingML: the parts that hold them (comments, their replies and who wrote
// them) and how Molat's review marks are spelled there. Shared by export and import.
import type { Actor, Attrs } from "@molat/engine";
import { isAuthor, MAX_AUTHOR_FIELD_LENGTH } from "@molat/engine";
import { childElements, el, firstChild, xmlDeclaration, type XmlElement } from "../xml.ts";
import { ns } from "./parts.ts";

/** One comment of a thread: who wrote it, its plain text, and when (epoch milliseconds; null when unknown). */
export interface DocxComment {
  readonly author: Actor;
  readonly body: string;
  readonly createdAt: number | null;
}

/** A comment thread: the first comment, then its replies. A `CommentThread` from `@molat/backend` is one. */
export interface DocxThread {
  /** The id the `comment` marks in the document carry. */
  readonly id: string;
  readonly comments: readonly DocxComment[];
  readonly isResolved: boolean;
}

/** When a suggestion was made. `SuggestionDetails` from `@molat/backend` is one. */
export interface DocxSuggestion {
  /** The id the `insertion` and `deletion` marks carry. */
  readonly suggestion: string;
  readonly createdAt: number | null;
}

export const reviewRelTypes = {
  comments: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments",
  commentsExtended: "http://schemas.microsoft.com/office/2011/relationships/commentsExtended",
  people: "http://schemas.microsoft.com/office/2011/relationships/people",
} as const;

const wml = "application/vnd.openxmlformats-officedocument.wordprocessingml";
export const reviewContentTypes = {
  comments: `${wml}.comments+xml`,
  commentsExtended: `${wml}.commentsExtended+xml`,
  people: `${wml}.people+xml`,
} as const;

/** Most comments a document may have; a file with more is refused. */
export const maxComments = 10_000;
/** Longest comment text kept, in UTF-16 code units (`commentLimits.maxBodyChars` in `@molat/backend`); the rest is cut. */
export const maxCommentChars = 10_000;
/** Most comment ranges open at one point of the document; starts past this are ignored. */
export const maxOpenComments = 50;

/** The `w15:presenceInfo` provider of the people Molat writes: its user id is the author's `Actor` as JSON. */
const presenceProvider = "Molat";
/** Longest user id read as an actor: four fields of MAX_AUTHOR_FIELD_LENGTH, escaped, and the JSON around them. */
const maxPresenceUserIdLength = 8 * MAX_AUTHOR_FIELD_LENGTH;

// ---- Dates ----

/** `w:date` of an epoch time, without milliseconds when it has none; undefined when there is no time. */
export function wordDate(time: number | null | undefined): string | undefined {
  if (typeof time !== "number" || !Number.isFinite(time) || Math.abs(time) > 8.64e15) return undefined;
  return new Date(time).toISOString().replace(/\.000Z$/, "Z");
}

const wordDatePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?$/;

/** Epoch milliseconds of a `w:date`, or null. A date with no zone, as some writers save it, is read as UTC. */
export function readWordDate(value: string | undefined): number | null {
  if (value === undefined || value.length > 40) return null;
  const match = wordDatePattern.exec(value);
  if (!match) return null;
  const time = Date.parse(match[1] ? value : `${value}Z`);
  return Number.isFinite(time) ? time : null;
}

// ---- Authors ----

/** An author name from a file, cut to what an `Actor` id may hold without splitting a surrogate pair. */
function authorId(name: string): string {
  let id = name.trim();
  if (id.length > MAX_AUTHOR_FIELD_LENGTH) {
    id = id.slice(0, MAX_AUTHOR_FIELD_LENGTH);
    if (/[\uD800-\uDBFF]$/.test(id)) id = id.slice(0, -1);
  }
  return id || "Unknown";
}

/**
 * Who an author name stands for. Names Molat wrote come back as the actor in `people.xml`; any other name (a Word
 * user) becomes a user whose id is the name.
 */
export type AuthorLookup = (name: string | undefined) => Actor;

/** Reads `people.xml`: the actors behind the author names Molat wrote. */
export function readPeople(root: XmlElement | undefined): AuthorLookup {
  const actors = new Map<string, Actor>();
  if (root) {
    for (const person of childElements(root, "w15:person")) {
      const name = person.attrs["w15:author"];
      const presence = firstChild(person, "w15:presenceInfo");
      const userId = presence?.attrs["w15:userId"];
      if (name === undefined || actors.has(name) || presence?.attrs["w15:providerId"] !== presenceProvider) continue;
      const actor = actorOfUserId(userId);
      if (actor) actors.set(name, actor);
    }
  }
  return (name) => (name !== undefined ? actors.get(name) : undefined) ?? { kind: "user", id: authorId(name ?? "") };
}

function actorOfUserId(userId: string | undefined): Actor | undefined {
  if (userId === undefined || userId.length > maxPresenceUserIdLength) return undefined;
  try {
    const value: unknown = JSON.parse(userId);
    return isAuthor(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** An actor as a suggestion mark's `author` attr. */
export function authorAttrs(actor: Actor): Attrs {
  return {
    kind: actor.kind,
    id: actor.id,
    ...(actor.model !== undefined ? { model: actor.model } : {}),
    ...(actor.runId !== undefined ? { runId: actor.runId } : {}),
  };
}

/** Author names written so far, with the actor each stands for. The first actor to take a name keeps it. */
export type PeopleWritten = Map<string, Actor>;

export function peopleXml(people: PeopleWritten): string {
  const persons = [...people].map(([name, actor]) =>
    el("w15:person", { "w15:author": name }, el("w15:presenceInfo", { "w15:providerId": presenceProvider, "w15:userId": JSON.stringify(authorAttrs(actor)) })),
  );
  return xmlDeclaration + el("w15:people", { "xmlns:w": ns.w, "xmlns:w15": ns.w15 }, persons.join(""));
}

// ---- Comments part ----

/** A comment as written: its `w:id`, and the paragraph id of its last paragraph (how replies point at it). */
export interface WrittenComment {
  readonly wordId: number;
  readonly authorName: string;
  readonly comment: DocxComment;
  readonly paraId: string;
  readonly parentParaId: string | undefined;
  readonly isResolved: boolean;
}

/** Paragraph ids are 8 hex digits below 0x80000000. */
export function paraIdOf(index: number): string {
  return (index + 1).toString(16).toUpperCase().padStart(8, "0");
}

export function commentsXml(comments: readonly WrittenComment[], paragraphText: (text: string) => string): string {
  const items = comments.map((written) => {
    const lines = written.comment.body.split(/\r\n|\n|\r/);
    const paragraphs = lines.map((line, index) => {
      const isLast = index === lines.length - 1;
      const reference = index === 0 ? el("w:r", undefined, el("w:annotationRef")) : "";
      return el("w:p", isLast ? { "w14:paraId": written.paraId, "w14:textId": "77777777" } : undefined, reference + paragraphText(line));
    });
    return el(
      "w:comment",
      { "w:id": written.wordId, "w:author": written.authorName, "w:date": wordDate(written.comment.createdAt), "w:initials": initialsOf(written.authorName) },
      paragraphs.join(""),
    );
  });
  return xmlDeclaration + el("w:comments", { "xmlns:w": ns.w, "xmlns:w14": ns.w14 }, items.join(""));
}

function initialsOf(name: string): string | undefined {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3)
    .map((word) => String.fromCodePoint(word.codePointAt(0)!))
    .join("");
  return initials || undefined;
}

export function commentsExtendedXml(comments: readonly WrittenComment[]): string {
  const items = comments.map((written) =>
    el("w15:commentEx", { "w15:paraId": written.paraId, "w15:paraIdParent": written.parentParaId, "w15:done": written.isResolved ? 1 : 0 }),
  );
  return xmlDeclaration + el("w15:commentsEx", { "xmlns:w15": ns.w15 }, items.join(""));
}

/** A comment as read from `comments.xml`, before replies are joined to their threads. */
export interface ReadComment {
  readonly wordId: string;
  readonly comment: DocxComment;
  /** `w14:paraId` of its last paragraph. */
  readonly paraId: string | undefined;
}

/** The plain text of a comment: paragraphs joined by newlines, tabs and breaks kept, cut at maxCommentChars. */
export function commentText(comment: XmlElement): string {
  let text = "";
  let paragraphs = 0;
  // Depth first, with an explicit stack: children are pushed in reverse so they come off in document order.
  const stack: (XmlElement | string)[] = [...comment.children].reverse();
  while (stack.length > 0 && text.length < maxCommentChars) {
    const node = stack.pop()!;
    if (typeof node === "string") continue;
    switch (node.name) {
      case "w:p":
        if (paragraphs++ > 0) text += "\n";
        break;
      case "w:t":
        for (const child of node.children) if (typeof child === "string") text += child;
        continue;
      case "w:tab":
        text += "\t";
        continue;
      case "w:br":
      case "w:cr":
        text += "\n";
        continue;
      case "w:delText":
      case "w:instrText":
        continue;
      default:
        break;
    }
    for (let index = node.children.length - 1; index >= 0; index--) stack.push(node.children[index]!);
  }
  if (text.length > maxCommentChars) {
    text = text.slice(0, maxCommentChars);
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
  }
  return text;
}

/** The last `w14:paraId` among a comment's paragraphs, which `commentsExtended.xml` names it by. */
function lastParaId(comment: XmlElement): string | undefined {
  let paraId: string | undefined;
  for (const p of childElements(comment, "w:p")) paraId = p.attrs["w14:paraId"] ?? paraId;
  return paraId;
}

/** Reads the `w:comment` elements of `comments.xml`; the caller checks their count against maxComments first. */
export function readComments(elements: readonly XmlElement[], authorOf: AuthorLookup): ReadComment[] {
  return elements.map((element) => ({
    wordId: element.attrs["w:id"] ?? "",
    paraId: lastParaId(element),
    comment: { author: authorOf(element.attrs["w:author"]), body: commentText(element), createdAt: readWordDate(element.attrs["w:date"]) },
  }));
}

/** From `commentsExtended.xml`: each paragraph id's parent paragraph id, and whether it is marked done. */
export interface CommentLinks {
  readonly parentOf: ReadonlyMap<string, string>;
  readonly isDone: ReadonlyMap<string, boolean>;
}

export function readCommentLinks(root: XmlElement | undefined): CommentLinks {
  const parentOf = new Map<string, string>();
  const isDone = new Map<string, boolean>();
  if (root) {
    for (const ex of childElements(root, "w15:commentEx")) {
      const paraId = ex.attrs["w15:paraId"];
      if (!paraId) continue;
      const parent = ex.attrs["w15:paraIdParent"];
      if (parent && parent !== paraId) parentOf.set(paraId, parent);
      isDone.set(paraId, ex.attrs["w15:done"] === "1" || ex.attrs["w15:done"] === "true");
    }
  }
  return { parentOf, isDone };
}
