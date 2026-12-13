// Tells screen reader users when a formatting toggle changes the marks at the selection,
// such as "Bold on" after Mod+B, through a polite live region beside the text box.
import type { EditorChange, EditorController } from "@molat/engine";
import { containerChoices, isCurrent } from "./block-choices.ts";
import { markControls } from "./formatting.ts";

/** What is announced when it turns on or off: the toolbar's marks, then its container toggles (lists and Quote). */
const announcedFormatting: readonly { readonly label: string; isOn(controller: EditorController): boolean }[] = [
  ...markControls.map((mark) => ({ label: mark.label, isOn: (controller: EditorController) => controller.isActive(mark.type) })),
  ...containerChoices.map((choice) => ({ label: choice.label, isOn: (controller: EditorController) => isCurrent(controller, choice) })),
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
 * "Bulleted list off, Numbered list on". Null when nothing should be said: the selection moved (what is
 * on there is new, not toggled), the change came from someone else (a collaborator, an agent), or
 * nothing announced changed.
 */
function formatAnnouncement(change: EditorChange, onBefore: ReadonlySet<string>, onAfter: ReadonlySet<string>): string | null {
  if (change.selectionChanged || change.actor.kind === "agent" || change.transaction.addToHistory === false) return null;
  const said: string[] = [];
  for (const { label } of announcedFormatting) {
    const wasOn = onBefore.has(label);
    const isOn = onAfter.has(label);
    if (wasOn !== isOn) said.push(`${label} ${isOn ? "on" : "off"}`);
  }
  return said.length > 0 ? said.join(", ") : null;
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
  return (change) => {
    const after = formattingOn(controller);
    const message = formatAnnouncement(change, before, after);
    before = after;
    const active = surface.ownerDocument.activeElement;
    if (message === null || !active || !surface.contains(active)) return;
    // A live region reads a change of text, so the same words again get a trailing no-break space.
    region.textContent = region.textContent === message ? `${message}\u00a0` : message;
  };
}
