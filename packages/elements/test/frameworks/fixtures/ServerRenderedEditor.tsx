"use client";
import "@molat/elements";
import type {} from "@molat/elements/react";
import type { Doc, EditorChange, EditorController } from "@molat/engine";

interface Props {
  controller: EditorController;
  onChange?: (change: EditorChange) => void;
  onDocChange?: (doc: Doc) => void;
}

// React 19 doesn't set properties or add `on…` listeners on a custom element it hydrates,
// so a server-rendered editor gets them from a ref callback, which runs after hydration too.
export function ServerRenderedEditor({ controller, onChange, onDocChange }: Props) {
  return (
    <molat-editor
      aria-label="Document"
      ref={(editor) => {
        if (!editor) return;
        editor.controller = controller;
        const change = (event: CustomEvent<EditorChange>) => onChange?.(event.detail);
        const docChange = (event: CustomEvent<{ readonly doc: Doc }>) => onDocChange?.(event.detail.doc);
        editor.addEventListener("molat-change", change);
        editor.addEventListener("molat-doc-change", docChange);
        return () => {
          editor.removeEventListener("molat-change", change);
          editor.removeEventListener("molat-doc-change", docChange);
        };
      }}
    />
  );
}
