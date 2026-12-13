import { createEditor, createSchema, defaultSchemaSpec, type Doc } from "@molat/engine";
import { describe, expect, it } from "vitest";
import { toSlides, withSpeakerNotes } from "../src/index.ts";

describe("withSpeakerNotes", () => {
  it("adds a top-level notes container that holds what the top level holds", () => {
    const spec = withSpeakerNotes();
    expect(spec.blocks.notes).toEqual({ kind: "container", children: defaultSchemaSpec.topLevel });
    expect(spec.topLevel).toEqual([...defaultSchemaSpec.topLevel, "notes"]);
    expect(defaultSchemaSpec.blocks.notes).toBeUndefined();
  });

  it("leaves a schema that already has the type alone", () => {
    const spec = withSpeakerNotes();
    expect(withSpeakerNotes(spec)).toBe(spec);
  });

  it("a document with notes is valid under it, and its notes reach the slide", () => {
    const doc: Doc = {
      blocks: [
        { id: "a", type: "heading", attrs: { level: 1 }, content: [{ text: "A" }] },
        { id: "n", type: "notes", children: [{ id: "n1", type: "paragraph", content: [{ text: "Say hello" }] }] },
      ],
    };
    const editor = createEditor({ schema: createSchema(withSpeakerNotes()), doc });
    expect(editor.doc.blocks.map((block) => block.id)).toEqual(["a", "n"]);
    expect(toSlides(editor.doc)[0]!.notes.map((block) => block.id)).toEqual(["n"]);
  });
});
