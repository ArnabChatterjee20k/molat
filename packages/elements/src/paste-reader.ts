// What reads pasted HTML and tables is loaded when someone first puts the caret in an editor, or at a paste that comes
// before that: a page that is only read doesn't need it, and it is as large as a tenth of the editor.
import type { Block, SchemaSpec } from "@molat/engine";

type PasteReader = typeof import("./paste-html.ts");

let reader: PasteReader | null = null;
let loading: Promise<unknown> | null = null;

/** Null when it is there. When loading fails, the next call tries again. */
export function loadPasteReader(): Promise<unknown> | null {
  if (reader) return null;
  loading ??= import("./paste-html.ts").then(
    (loaded) => (reader = loaded),
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

/** Reads with what `loadPasteReader` loaded; the view calls it only once that is there. */
export const readWithLoaded = (kind: "html" | "text", pasted: string, schema: SchemaSpec | undefined, customBlocks: Parameters<PasteReader["pasteSchema"]>[0]): readonly Block[] | null =>
  reader && reader[kind === "html" ? "readPastedHtml" : "readPastedText"](pasted, schema ?? reader.pasteSchema(customBlocks));
