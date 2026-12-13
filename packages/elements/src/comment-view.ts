// Small pieces of comment markup the popover and the panel share. Everything from the store is untrusted
// text: it goes in with textContent, never as HTML.
import type { Actor } from "@molat/engine";

/** How a comment's author is named: their id, and "(agent)" after an agent's. */
export function authorLabel(author: Actor): string {
  return author.kind === "agent" ? `${author.id} (agent)` : author.id;
}

/** A `<time>` for epoch milliseconds, or null when they aren't a date. */
export function timeElement(doc: Document, createdAt: number): HTMLTimeElement | null {
  const date = new Date(createdAt);
  if (!Number.isFinite(createdAt) || Number.isNaN(date.getTime())) return null;
  const time = doc.createElement("time");
  time.dateTime = date.toISOString();
  time.textContent = date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return time;
}

/** A `<p>` or `<span>` of plain text. */
export function textElement<Tag extends "p" | "span">(doc: Document, tag: Tag, className: string, text: string): HTMLElementTagNameMap[Tag] {
  const element = doc.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}
