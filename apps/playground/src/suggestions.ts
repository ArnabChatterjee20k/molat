// Suggestions: the toggle, the card and the panel on one editor, with the memory backend's suggestion details.
import "@molat/elements";
import "@molat/elements/styles.css";
import type { MolatEditor, MolatSuggestionCard, MolatSuggestionsPanel, MolatToolbar } from "@molat/elements";
import { createEditor, type Actor, type Block, type Doc, type Editor, type Mark } from "@molat/engine";
import type { InputMode } from "@molat/view";
import { createMemoryBackend } from "../../../packages/backend-conformance/src/memory-backend.ts";

declare global {
  interface Window {
    /** The editor, for e2e tests and poking in the console. */
    molatSuggestions: { controller: Editor };
  }
}

const you: Actor = { kind: "user", id: "you" };
const writer: Actor = { kind: "agent", id: "molat-writer", model: "claude" };
const documentId = "playground-suggestions";

const insertion = (suggestion: string, author: Actor): Mark => ({ type: "insertion", attrs: { suggestion, author: { ...author } } });
const deletion = (suggestion: string, author: Actor): Mark => ({ type: "deletion", attrs: { suggestion, author: { ...author } } });

const blocks: Block[] = [
  { id: "title", type: "heading", attrs: { level: 1 }, content: [{ text: "Suggestions" }] },
  {
    id: "fox",
    type: "paragraph",
    content: [
      { text: "The quick brown fox " },
      { text: "jumps", marks: [deletion("s-leap", writer)] },
      { text: "leaps", marks: [insertion("s-leap", writer)] },
      { text: " over the lazy dog." },
    ],
  },
  {
    id: "tone",
    type: "paragraph",
    content: [
      { text: "We " },
      { text: "think that we", marks: [deletion("s-tone", writer)] },
      { text: "should", marks: [insertion("s-tone", writer)] },
      { text: " ship this on Friday, " },
      { text: "which is really", marks: [deletion("s-filler", writer)] },
      { text: " before the demo." },
    ],
  },
  {
    id: "ask",
    type: "paragraph",
    content: [{ text: "Please review the draft " }, { text: "as soon as possible", marks: [insertion("s-you", you)] }, { text: "." }],
  },
  { id: "last", type: "paragraph", content: [{ text: "Add your own words here:" }] },
];
const doc: Doc = { blocks };

const input = (new URLSearchParams(location.search).get("input") as InputMode | null) ?? "auto";

const editor = createEditor({ doc, actor: you });
const element = document.getElementById("editor") as MolatEditor;
element.viewOptions = { actor: you, input };
element.controller = editor;
document.querySelector<MolatToolbar>("molat-toolbar")!.controller = editor;
const panel = document.getElementById("panel") as MolatSuggestionsPanel;
panel.controller = editor;

// The memory backend keeps what a suggestion carries beside the document.
const store = createMemoryBackend().backend({ actor: you }).suggestionDetails!;
await store.put(documentId, "s-leap", { reason: "\"Leaps\" is more vivid than \"jumps\" and matches the next paragraph.", alternatives: ["bounds", "springs"], skill: "polish" });
await store.put(documentId, "s-tone", { reason: "Shorter and more direct.", alternatives: ["must", "will"], skill: "tighten" });
await store.put(documentId, "s-filler", { reason: "\"Which is really\" adds nothing.", alternatives: [], skill: "tighten" });

const card = document.getElementById("card") as MolatSuggestionCard;
card.controller = editor;
card.details = (id) => store.get(documentId, id);

window.molatSuggestions = { controller: editor };
document.getElementById("mode")!.textContent = element.view?.inputMode ?? input;
