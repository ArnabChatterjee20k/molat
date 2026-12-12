// @vitest-environment node
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { describe, expect, it } from "vitest";
import { countedController } from "../../../../test-support/typing.ts";

describe("<molat-editor> rendered by Vue on the server", () => {
  it("imports @molat/elements with no DOM and renders the bare tag", async () => {
    expect(typeof window).toBe("undefined");
    const { default: Editor } = await import("./fixtures/Editor.vue");
    const html = await renderToString(createSSRApp(() => h(Editor, { controller: countedController().controller, docChangeDelay: 50 })));
    // The controller (an object) stays off the HTML. A number bound with .prop renders as an
    // attribute the element ignores (HTML lowercases it); hydration sets the property.
    expect(html).toBe('<molat-editor aria-label="Document" docChangeDelay="50"></molat-editor>');
  });
});
