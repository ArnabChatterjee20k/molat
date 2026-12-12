// @vitest-environment node
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import type { EditorController } from "@molat/engine";

vi.mock("@molat/elements", () => {
  throw new Error("@molat/elements was loaded during server rendering");
});

describe("@molat/svelte on the server", () => {
  it("imports with no DOM and renders to a string without throwing", async () => {
    expect(typeof window).toBe("undefined");
    const { MolatEditor, MolatToolbar } = await import("../src/index.ts");
    const controller = {} as EditorController;
    const editor = render(MolatEditor, { props: { controller, id: "notes", "aria-label": "Notes" } });
    expect(editor.body).toContain('<molat-editor id="notes" aria-label="Notes"></molat-editor>');
    const toolbar = render(MolatToolbar, { props: { controller, "link-popover": "links" } });
    const withoutHydrationMarkers = toolbar.body.replaceAll(/<!--[^>]*-->/g, "");
    expect(withoutHydrationMarkers).toBe('<molat-toolbar link-popover="links"></molat-toolbar>');
  });
});
