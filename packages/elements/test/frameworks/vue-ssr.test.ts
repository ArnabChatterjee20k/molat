// @vitest-environment node
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { describe, expect, it } from "vitest";

const doc = { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "hi" }] }] };

describe("<molat-editor> rendered by Vue on the server", () => {
  it("imports @molat/elements with no DOM and renders the bare tag", async () => {
    expect(typeof window).toBe("undefined");
    const { default: Editor } = await import("./fixtures/Editor.vue");
    const html = await renderToString(createSSRApp(() => h(Editor, { doc })));
    // The doc (an object bound with .prop) stays off the HTML; hydration sets the property.
    expect(html).toBe('<molat-editor aria-label="Document"></molat-editor>');
  });
});
