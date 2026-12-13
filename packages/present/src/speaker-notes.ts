import { defaultSchemaSpec, type SchemaSpec } from "@molat/engine";

/**
 * `base` with a top-level block for speaker notes: a container that holds whatever the top level
 * holds. `toSlides` moves these blocks into a slide's `notes`, so only the presenter window shows them.
 * With a `notesType` other than "notes", pass the same type to `toSlides({ notesType })` (or the
 * `notes-type` attribute of `<molat-presentation>` and `<molat-presenter>`), or the notes show as slide content.
 */
export function withSpeakerNotes(base: SchemaSpec = defaultSchemaSpec, notesType = "notes"): SchemaSpec {
  if (base.blocks[notesType]) return base;
  return {
    ...base,
    blocks: { ...base.blocks, [notesType]: { kind: "container", children: [...base.topLevel] } },
    topLevel: [...base.topLevel, notesType],
  };
}
