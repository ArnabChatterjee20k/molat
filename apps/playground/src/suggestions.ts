// Suggestions: the toggle, the card and the panel on one editor, with the memory backend's suggestion details.
import "@molat/elements";
import "@molat/elements/styles.css";
import type { MolatBlockMenu, MolatEditor, MolatFindBar, MolatLinkPopover, MolatMathPopover, MolatSuggestionCard, MolatSuggestionsPanel, MolatTableMenu, MolatToolbar } from "@molat/elements";
import { createEditor, type Actor, type Block, type BlockSuggestion, type Doc, type Editor, type Mark } from "@molat/engine";
import type { InputMode } from "@molat/view";
import { createMemoryBackend } from "@molat/backend/memory";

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
const on = (kind: BlockSuggestion["kind"], suggestion: string, author: Actor, extra: Partial<BlockSuggestion> = {}): BlockSuggestion => ({ kind, suggestion, author: { ...author }, ...extra });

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
  { id: "plan", type: "heading", attrs: { level: 2 }, content: [{ text: "The plan" }], suggestion: on("set", "s-heading", writer, { previous: { blockType: "heading", attrs: { level: 1 } } }) },
  {
    id: "quote",
    type: "blockquote",
    children: [{ id: "quote-text", type: "paragraph", content: [{ text: "Ship small, ship often." }] }],
    suggestion: on("insert", "s-quote", writer),
  },
  { id: "first-half", type: "paragraph", content: [{ text: "One thought ends here." }] },
  { id: "second-half", type: "paragraph", content: [{ text: "Another starts here." }], suggestion: on("split", "s-break", writer, { from: "first-half" }) },
  { id: "joined", type: "paragraph", content: [{ text: "And this belongs to the one above." }], suggestion: on("join", "s-join", writer) },
  {
    id: "old-list",
    type: "bullet_list",
    children: [
      { id: "old-1", type: "list_item", children: [{ id: "old-1-text", type: "paragraph", content: [{ text: "An item nobody needs" }] }] },
      { id: "old-2", type: "list_item", children: [{ id: "old-2-text", type: "paragraph", content: [{ text: "Another one" }] }] },
    ],
    suggestion: on("remove", "s-list", writer),
  },
  {
    id: "steps",
    type: "ordered_list",
    children: [
      { id: "step-1", type: "list_item", children: [{ id: "step-1-text", type: "paragraph", content: [{ text: "Write it down" }] }] },
      { id: "step-2", type: "list_item", children: [{ id: "step-2-text", type: "paragraph", content: [{ text: "Hold a meeting" }] }], suggestion: on("remove", "s-step", writer) },
    ],
  },
  { id: "rule", type: "horizontal_rule", suggestion: on("remove", "s-rule", writer) },
  { id: "divider", type: "horizontal_rule" },
  { id: "extra", type: "paragraph", content: [{ text: "This whole paragraph can go." }] },
  { id: "last", type: "paragraph", content: [{ text: "Add your own words here:" }] },
];
const doc: Doc = { blocks };

const input = (new URLSearchParams(location.search).get("input") as InputMode | null) ?? "auto";

const editor = createEditor({ doc, actor: you });
const element = document.getElementById("editor") as MolatEditor;
element.viewOptions = { actor: you, input };
element.controller = editor;
// An app would look its people up; suggestions carry only their ids.
const names = new Map([[you.id, "You"], [writer.id, "Molat Writer"]]);
element.authorNames = (author) => names.get(author.id);
for (const control of document.querySelectorAll<MolatToolbar | MolatFindBar | MolatLinkPopover | MolatTableMenu | MolatBlockMenu | MolatMathPopover>("molat-toolbar, molat-find-bar, molat-link-popover, molat-table-menu, molat-block-menu, molat-math-popover")) control.controller = editor;
const panel = document.getElementById("panel") as MolatSuggestionsPanel;
panel.controller = editor;

// The memory backend keeps what a suggestion carries beside the document.
const store = createMemoryBackend().backend({ actor: you }).suggestionDetails!;
await store.put(documentId, "s-leap", { kind: "Word choice", reason: "\"Leaps\" is more vivid than \"jumps\" and matches the next paragraph.", alternatives: ["bounds", "springs"], skill: "polish" });
await store.put(documentId, "s-tone", { kind: "Shorter", reason: "Shorter and more direct.", alternatives: ["must", "will"], skill: "tighten" });
await store.put(documentId, "s-filler", { kind: "Shorter", reason: "\"Which is really\" adds nothing.", alternatives: [], skill: "tighten" });

const card = document.getElementById("card") as MolatSuggestionCard;
card.controller = editor;
card.details = (id) => store.get(documentId, id);
panel.kinds = new Map((await store.list(documentId)).flatMap(({ suggestion, kind }) => (kind === undefined ? [] : [[suggestion, kind] as const])));

window.molatSuggestions = { controller: editor };
document.getElementById("mode")!.textContent = element.view?.inputMode ?? input;
