import { chartBlock } from "@molat/charts";
import { createEditor, type Editor } from "@molat/engine";
import "@molat/elements";
import "@molat/elements/styles.css";
import type { MolatPresenter } from "@molat/elements";
import { deck, deckSchema } from "./deck.ts";

declare global {
  interface Window {
    /** Handles for e2e tests and manual poking in the console. */
    molatPresenter: { editor: Editor; element: MolatPresenter };
  }
}

// Its own editor for the same document: only the position in the deck travels between windows.
const editor = createEditor({ schema: deckSchema, blocks: [chartBlock], doc: deck });
const element = document.querySelector<MolatPresenter>("molat-presenter")!;
element.controller = editor;
window.molatPresenter = { editor, element };
