"use client";
// The server-rendered editor of docs/frameworks.md, with a toolbar and the document as Markdown below it.
import "@molat/elements";
import type { MolatEditor } from "@molat/elements";
import type {} from "@molat/elements/react";
import type { Doc } from "@molat/engine";
import { toMarkdown } from "@molat/format";
import { useCallback, useState } from "react";

/** The toolbar fills itself in, also before React hydrates (docs/frameworks.md). */
const drawsItself = { dangerouslySetInnerHTML: { __html: "" }, suppressHydrationWarning: true };

export function Notes({ doc }: { doc: Doc }) {
  const [markdown, setMarkdown] = useState(() => toMarkdown(doc));
  const [controller, setController] = useState<MolatEditor["controller"]>(null);
  const [surface, setSurface] = useState<MolatEditor | null>(null);
  const connect = useCallback((editor: MolatEditor | null) => {
    if (!editor) return;
    editor.doc = doc;
    setController(editor.controller);
    setSurface(editor);
    const listener = (event: CustomEvent<{ readonly doc: Doc }>) => setMarkdown(toMarkdown(event.detail.doc));
    editor.addEventListener("molat-doc-change", listener);
    return () => editor.removeEventListener("molat-doc-change", listener);
  }, [doc]);
  return (
    <main>
      <molat-toolbar controller={controller} {...drawsItself} />
      <molat-editor aria-label="Notes" ref={connect} />
      {surface && <molat-emoji-menu controller={controller} surface={surface} />}
      <pre id="markdown">{markdown}</pre>
    </main>
  );
}
