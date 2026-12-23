// The document the two people write in. site/index.html holds the same text, which the editors replace.
import type { Actor, Doc } from "@molat/engine";

export const you: Actor = { kind: "user", id: "you" };
export const ben: Actor = { kind: "user", id: "ben" };

const paragraph = (id: string, text: string) => ({ id, type: "paragraph", content: [{ text }] });

export const dinnerPlan: Doc = {
  blocks: [
    { id: "dinner", type: "heading", attrs: { level: 3 }, content: [{ text: "Release dinner, Friday" }] },
    paragraph("table", "Table for eight at seven. Two vegetarians, one nut allergy."),
    {
      id: "jobs",
      type: "bullet_list",
      children: [
        { id: "job-1", type: "list_item", children: [paragraph("job-1-text", "Book the room")] },
        { id: "job-2", type: "list_item", children: [paragraph("job-2-text", "Ben brings the projector")] },
      ],
    },
    paragraph("cake", "Still open: who picks up the cake?"),
  ],
};
