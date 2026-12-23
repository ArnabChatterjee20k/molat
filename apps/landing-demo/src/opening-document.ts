// The document the page opens with. site/index.html holds the same text, which the editor replaces.
import type { Actor, Doc, Mark } from "@molat/engine";

export const visitorActor: Actor = { kind: "user", id: "you" };
export const agentActor: Actor = { kind: "agent", id: "agent", model: "scripted", runId: "landing-page" };

/** The suggestion the page opens with. The headline is true with it, and still a sentence without it. */
export const openingSuggestion = "and-agents";

const added: Mark = { type: "insertion", attrs: { suggestion: openingSuggestion, author: { ...agentActor } } };

export const openingDocument: Doc = {
  blocks: [
    { id: "title", type: "heading", attrs: { level: 1 }, content: [{ text: "People" }, { text: " and agents", marks: [added] }, { text: " edit the same document." }] },
    { id: "what", type: "paragraph", content: [{ text: "Molat is a rich-text editor for people and AI agents, on an engine written from scratch. You are in it now: click anywhere in this text and type." }] },
    { id: "how", type: "paragraph", content: [{ text: "Every change has an author. Edits can wait as suggestions until someone says yes. It works offline, and you bring your own backend." }] },
  ],
};
