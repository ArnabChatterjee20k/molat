// @vitest-environment node
// Server rendering, as a Next.js App Router page does it: no DOM.
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { countedController } from "../../../../test-support/typing.ts";

describe("<molat-editor> rendered by React on the server", () => {
  it("imports @molat/elements with no DOM and renders the bare tag", async () => {
    expect(typeof window).toBe("undefined");
    expect(typeof customElements).toBe("undefined");
    const { Editor } = await import("./fixtures/Editor.tsx");
    const html = renderToString(<Editor controller={countedController().controller} onChange={() => {}} />);
    expect(html).toBe('<molat-editor aria-label="Document"></molat-editor>');
  });
});
