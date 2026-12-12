"use client";
import "@molat/elements";
import type {} from "@molat/elements/react";
import type { Doc } from "@molat/engine";

export function Editor({ doc, onDocChange }: { doc?: Doc; onDocChange?: (doc: Doc) => void }) {
  return <molat-editor aria-label="Document" doc={doc} onmolat-doc-change={(event) => onDocChange?.(event.detail.doc)} />;
}
