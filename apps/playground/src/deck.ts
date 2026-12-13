import { createSchema, type Doc } from "@molat/engine";
import { withSpeakerNotes } from "@molat/present";

// The demo deck, shared by the audience page (present.html) and the presenter window (presenter.html).

/** The default schema plus a top-level `notes` block for speaker notes. */
export const deckSchema = createSchema(withSpeakerNotes());

const para = (id: string, text: string) => ({ id, type: "paragraph", content: [{ text }] });
const notes = (id: string, text: string) => ({ id, type: "notes", children: [para(`${id}-p`, text)] });

export const deck: Doc = {
  blocks: [
    { id: "intro", type: "heading", attrs: { level: 1 }, content: [{ text: "Molat" }] },
    para("intro-1", "A rich-text editor you can present from."),
    notes("intro-notes", "Welcome everyone. Introduce the editor in one sentence."),
    { id: "plan", type: "heading", attrs: { level: 1 }, content: [{ text: "Plan" }] },
    {
      id: "plan-list",
      type: "bullet_list",
      children: [
        { id: "pl1", type: "list_item", children: [para("pl1p", "Headings become slides")] },
        { id: "pl2", type: "list_item", children: [para("pl2p", "Rules split slides too")] },
      ],
    },
    notes("plan-notes", "Show a heading turning into a slide."),
    { id: "rule", type: "horizontal_rule" },
    para("question", "Questions?"),
    { id: "long", type: "heading", attrs: { level: 1 }, content: [{ text: "A long slide" }] },
    ...Array.from({ length: 30 }, (_, i) => para(`long-${i}`, `Line ${i + 1} of a slide with more text than fits.`)),
  ],
};
