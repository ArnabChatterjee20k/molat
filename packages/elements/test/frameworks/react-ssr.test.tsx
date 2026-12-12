// @vitest-environment node
// Server rendering, as a Next.js App Router page does it: no DOM.
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

const doc = { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "hi" }] }] };

describe("<molat-editor> rendered by React on the server", () => {
  it("imports @molat/elements with no DOM, and renders the bare tag", async () => {
    expect(typeof window).toBe("undefined");
    expect(typeof customElements).toBe("undefined");
    const { Editor } = await import("./fixtures/Editor.tsx");
    const { ServerRenderedEditor } = await import("./fixtures/ServerRenderedEditor.tsx");
    expect(renderToString(<Editor doc={doc} onDocChange={() => {}} />)).toBe('<molat-editor aria-label="Document"></molat-editor>');
    expect(renderToString(<ServerRenderedEditor doc={doc} />)).toBe('<molat-editor aria-label="Document"></molat-editor>');
  });
});
