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
    { id: "numbers", type: "heading", attrs: { level: 1 }, content: [{ text: "Numbers" }] },
    {
      id: "visits",
      type: "table",
      children: [
        { id: "visits-month", type: "table_column" },
        { id: "visits-readers", type: "table_column" },
        { id: "visits-writers", type: "table_column" },
        ...[["Month", "Readers", "Writers"], ["January", "420", "180"], ["February", "510", "240"], ["March", "640", "330"]].map((cells, row) => ({
          id: `visits-${row}`,
          type: "table_row",
          attrs: { header: row === 0 },
          children: cells.map((text, column) => ({
            id: `visits-${row}-${column}`,
            type: "table_cell",
            attrs: { column: ["visits-month", "visits-readers", "visits-writers"][column]! },
            children: [para(`visits-${row}-${column}-p`, text)],
          })),
        })),
      ],
    },
    {
      id: "visits-chart",
      type: "chart",
      attrs: {
        spec: { version: 1, type: "column", x: "Month", y: ["Readers", "Writers"], title: "Readers and writers", alt: "Readers and writers from January to March, both rising each month." },
        csv: "Month,Readers,Writers\nJanuary,420,180\nFebruary,510,240\nMarch,640,330\n",
        source: { tableId: "visits" },
      },
    },
    notes("numbers-notes", "The chart follows the table: change a number in the table and the chart changes too."),
    { id: "long", type: "heading", attrs: { level: 1 }, content: [{ text: "A long slide" }] },
    ...Array.from({ length: 30 }, (_, i) => para(`long-${i}`, `Line ${i + 1} of a slide with more text than fits.`)),
  ],
};
