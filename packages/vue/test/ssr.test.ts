// @vitest-environment node
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { describe, expect, it, vi } from "vitest";
import type { EditorController } from "@molat/engine";

vi.mock("@molat/elements", () => {
  throw new Error("@molat/elements was loaded during server rendering");
});

describe("@molat/vue on the server", () => {
  it("imports with no DOM and renders to a string without throwing", async () => {
    expect(typeof window).toBe("undefined");
    const { MolatEditor, MolatToolbar } = await import("../src/index.ts");
    const controller = {} as EditorController;
    const app = createSSRApp(() => [
      h(MolatToolbar, { controller, "link-popover": "links" }),
      h(MolatEditor, { controller, id: "notes", "aria-label": "Notes" }),
    ]);
    const html = await renderToString(app);
    expect(html).toBe('<!--[--><molat-toolbar link-popover="links"></molat-toolbar><molat-editor id="notes" aria-label="Notes"></molat-editor><!--]-->');
  });
});
