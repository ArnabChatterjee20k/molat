// @vitest-environment node
// Server rendering, as a Next.js App Router page does it: no DOM, and the custom elements must
// not load (they'd define classes over HTMLElement and call customElements.define).
import { readFileSync } from "node:fs";
import { createElement as h, StrictMode } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { EditorController } from "@molat/engine";

vi.mock("@molat/elements", () => {
  throw new Error("@molat/elements was loaded during server rendering");
});

describe("@molat/react on the server", () => {
  it("imports with no DOM and renders to a string without throwing", async () => {
    expect(typeof window).toBe("undefined");
    expect(typeof document).toBe("undefined");
    expect(typeof customElements).toBe("undefined");

    const { MolatEditor, MolatToolbar, MolatSlashMenu } = await import("../src/index.ts");
    const controller = {} as EditorController; // never touched on the server
    const html = renderToString(
      h(
        StrictMode,
        null,
        h(MolatToolbar, { controller, "link-popover": "links" }),
        h(MolatEditor, { controller, id: "notes", className: "notes", "aria-label": "Notes", onChange: () => {} }),
        h(MolatSlashMenu, { controller, surface: "notes" }),
      ),
    );
    expect(html).toBe(
      '<molat-toolbar link-popover="links"></molat-toolbar>' +
        '<molat-editor id="notes" class="notes" aria-label="Notes"></molat-editor>' +
        '<molat-slash-menu surface="notes"></molat-slash-menu>',
    );
  });

  it('marks every component module "use client", so server component files can import them', () => {
    for (const file of ["editor.ts", "chrome.ts"]) {
      const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
      expect(source.startsWith('"use client";'), file).toBe(true);
    }
  });
});
