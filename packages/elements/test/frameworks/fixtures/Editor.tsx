"use client";
import "@molat/elements";
import type {} from "@molat/elements/react";
import type { Doc, EditorChange, EditorController } from "@molat/engine";

interface Props {
  controller: EditorController;
  docChangeDelay?: number;
  onChange?: (change: EditorChange) => void;
  onDocChange?: (doc: Doc) => void;
}

export function Editor({ controller, docChangeDelay, onChange, onDocChange }: Props) {
  return (
    <molat-editor
      aria-label="Document"
      controller={controller}
      docChangeDelay={docChangeDelay}
      onmolat-change={(event) => onChange?.(event.detail)}
      onmolat-doc-change={(event) => onDocChange?.(event.detail.doc)}
    />
  );
}
