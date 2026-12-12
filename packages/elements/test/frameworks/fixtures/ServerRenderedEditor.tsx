"use client";
import "@molat/elements";
import type {} from "@molat/elements/react";
import type { Doc } from "@molat/engine";

// React 19 doesn't set properties or add `on…` listeners on an element it hydrates, so a ref callback does both.
export function ServerRenderedEditor({ doc, onDocChange }: { doc: Doc; onDocChange?: (doc: Doc) => void }) {
  return (
    <molat-editor
      aria-label="Document"
      ref={(editor) => {
        if (!editor) return;
        editor.doc = doc;
        const listener = (event: CustomEvent<{ readonly doc: Doc }>) => onDocChange?.(event.detail.doc);
        editor.addEventListener("molat-doc-change", listener);
        return () => editor.removeEventListener("molat-doc-change", listener);
      }}
    />
  );
}
