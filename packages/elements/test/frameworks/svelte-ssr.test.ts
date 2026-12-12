// @vitest-environment node
import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import { editorServerHtml } from "./fixtures/server-html.ts";

const doc = { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "hi" }] }] };

describe("<molat-editor> rendered by Svelte on the server", () => {
  it("imports @molat/elements with no DOM and renders the bare tag", async () => {
    expect(typeof window).toBe("undefined");
    const { default: Editor } = await import("./fixtures/Editor.svelte");
    const { body } = render(Editor, { props: { doc } });
    expect(body).toBe(editorServerHtml); // the HTML svelte.svelte.test.ts hydrates
  });
});
