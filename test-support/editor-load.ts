// Loads a document the way an app does, for tests that compare a validator with what the editor really takes.
import { createEditor, type Doc, type Schema } from "@molat/engine";

/**
 * What an editor holds after loading `doc`, or the code it refused it with. The editor tidies a document before it
 * checks it, so this can differ from what the engine's `validateDoc` says of the same document. Any other throw goes through.
 */
export function loadInEditor(doc: unknown, schema: Schema): { readonly ok: true; readonly doc: Doc } | { readonly ok: false; readonly code: string } {
  try {
    return { ok: true, doc: createEditor({ doc: doc as Doc, schema }).doc };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (!(error instanceof Error) || error instanceof TypeError || error instanceof RangeError || typeof code !== "string") throw error;
    return { ok: false, code };
  }
}
