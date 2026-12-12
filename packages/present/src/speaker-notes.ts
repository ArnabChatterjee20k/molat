import { defaultSchemaSpec, type SchemaSpec } from "@molat/engine";

/**
 * `base` with a top-level block for speaker notes: a container that holds whatever the top level
 * holds. `toSlides` moves these blocks into a slide's `notes`, so only the presenter window shows them.
 */
export function withSpeakerNotes(base: SchemaSpec = defaultSchemaSpec, notesType = "notes"): SchemaSpec {
  if (base.blocks[notesType]) return base;
  return {
    ...base,
    blocks: { ...base.blocks, [notesType]: { kind: "container", children: [...base.topLevel] } },
    topLevel: [...base.topLevel, notesType],
  };
}
