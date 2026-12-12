// @vitest-environment node
import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import { countedController } from "../../../../test-support/typing.ts";
import { editorServerHtml } from "./fixtures/server-html.ts";

describe("<molat-editor> rendered by Svelte on the server", () => {
  it("imports @molat/elements with no DOM and renders the bare tag", async () => {
    expect(typeof window).toBe("undefined");
    const { default: Editor } = await import("./fixtures/Editor.svelte");
    const { body } = render(Editor, { props: { controller: countedController().controller, onChange: () => {} } });
    expect(body).toBe(editorServerHtml); // the HTML svelte.test.ts hydrates
  });
});
