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
    // The controller (an object) stays off the HTML; a number bound with .prop renders as its attribute.
    expect(html).toBe('<molat-editor aria-label="Document" doc-change-delay="50"></molat-editor>');
  });
});
