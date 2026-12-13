// Tells screen reader users when a formatting toggle changes the marks at the selection,
// such as "Bold on" after Mod+B, through a polite live region beside the text box.
import type { BlockId, EditorChange, EditorController, Selection } from "@molat/engine";
import { containerChoices, isCurrent } from "./block-choices.ts";
import { markControls } from "./formatting.ts";

/**
 * What is announced when it turns on or off: the toolbar's marks, then its container toggles (the lists
 * and Quote). A list or quote holds the caret's block, so it is announced even when the edit also moved
 * the caret within that block.
 */
const announcedFormatting: readonly { readonly label: string; readonly isBlockLevel: boolean; isOn(controller: EditorController): boolean }[] = [
  ...markControls.map((mark) => ({ label: mark.label, isBlockLevel: false, isOn: (controller: EditorController) => controller.isActive(mark.type) })),
  ...containerChoices.map((choice) => ({ label: choice.label, isBlockLevel: true, isOn: (controller: EditorController) => isCurrent(controller, choice) })),
];

/** The polite, visually hidden region the editor's announcements are read from. */
export function createAnnouncementRegion(owner: Document): HTMLElement {
  const region = owner.createElement("div");
  region.className = "molat-format-announcements molat-visually-hidden";
  region.setAttribute("role", "status");
  region.setAttribute("aria-live", "polite");
  region.setAttribute("aria-atomic", "true");
  // Hidden without styles.css too: a page may use <molat-editor> without the elements' stylesheet.
  Object.assign(region.style, { position: "absolute", width: "1px", height: "1px", margin: "-1px", overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" });
  return region;
}

/**
 * What to say after `change`, given what was on before it: "Bold on", "Bold off, Italic off",
 * "Bulleted list off, Numbered list on". Null when nothing should be said: the change came from someone
 * else (a collaborator, an agent), nothing announced changed, or the selection moved, so what is on
 * there is new, not toggled. One exception: when the person's own edit moved the caret but left it in
 * the same block, such as a slash-menu list or quote that also removes the typed "/query", a list or
 * quote that turned on or off there was toggled. Marks stay silent then: text pasted or typed over can
 * change the marks at the caret without anyone toggling them.
 */
function formatAnnouncement(change: EditorChange, onBefore: ReadonlySet<string>, onAfter: ReadonlySet<string>, isSameBlock: boolean): string | null {
  if (change.actor.kind === "agent" || change.transaction.addToHistory === false) return null;
  const isListToggleOnly = change.selectionChanged && change.docChanged && isSameBlock;
  if (change.selectionChanged && !isListToggleOnly) return null;
  const said: string[] = [];
  for (const { label, isBlockLevel } of announcedFormatting) {
    if (isListToggleOnly && !isBlockLevel) continue;
    const wasOn = onBefore.has(label);
    const isOn = onAfter.has(label);
    if (wasOn !== isOn) said.push(`${label} ${isOn ? "on" : "off"}`);
  }
  return said.length > 0 ? said.join(", ") : null;
}

/** The block the selection's head is in, or null for a selection of whole blocks. */
function headBlock(selection: Selection): BlockId | null {
  return selection.kind === "text" ? selection.head.blockId : null;
}

/** The labels of the announced marks and containers that are on at the selection now. */
function formattingOn(controller: EditorController): Set<string> {
  return new Set(announcedFormatting.filter((item) => item.isOn(controller)).map((item) => item.label));
}

/**
 * A listener for every change of `controller` that announces formatting toggles in `region` while
 * focus is in `surface`. A toolbar toggle that keeps focus says its own pressed state, so it isn't
 * announced twice.
 */
export function formattingAnnouncer(controller: EditorController, surface: HTMLElement, region: HTMLElement): (change: EditorChange) => void {
  let before = formattingOn(controller);
  let blockBefore = headBlock(controller.selection);
  return (change) => {
    const after = formattingOn(controller);
    const blockAfter = headBlock(controller.selection);
    const message = formatAnnouncement(change, before, after, blockAfter !== null && blockAfter === blockBefore);
    before = after;
    blockBefore = blockAfter;
    const active = surface.ownerDocument.activeElement;
    if (message === null || !active || !surface.contains(active)) return;
    // A live region reads a change of text, so the same words again get a trailing no-break space.
    region.textContent = region.textContent === message ? `${message}\u00a0` : message;
  };
}
