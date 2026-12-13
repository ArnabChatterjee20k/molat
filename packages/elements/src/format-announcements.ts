// Tells screen reader users when a formatting toggle changes the marks at the selection,
// such as "Bold on" after Mod+B, through a polite live region beside the text box.
import type { EditorChange, EditorController } from "@molat/engine";
import { markControls } from "./formatting.ts";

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
 * What to say after `change`, given the marks that were on before it: "Bold on", "Bold off, Italic off".
 * Null when nothing should be said: the selection moved (the marks there are new, not toggled), the
 * change came from someone else (a collaborator, an agent), or no announced mark changed.
 */
function formatAnnouncement(change: EditorChange, marksBefore: ReadonlySet<string>, marksAfter: ReadonlySet<string>): string | null {
  if (change.selectionChanged || change.actor.kind === "agent" || change.transaction.addToHistory === false) return null;
  const said: string[] = [];
  for (const mark of markControls) {
    const wasOn = marksBefore.has(mark.type);
    const isOn = marksAfter.has(mark.type);
    if (wasOn !== isOn) said.push(`${mark.label} ${isOn ? "on" : "off"}`);
  }
  return said.length > 0 ? said.join(", ") : null;
}

/** The announced marks that are on at the selection now. */
function marksOn(controller: EditorController): Set<string> {
  return new Set(markControls.filter((mark) => controller.isActive(mark.type)).map((mark) => mark.type));
}

/**
 * A listener for every change of `controller` that announces formatting toggles in `region` while
 * focus is in `surface`. A toolbar toggle that keeps focus says its own pressed state, so it isn't
 * announced twice.
 */
export function formattingAnnouncer(controller: EditorController, surface: HTMLElement, region: HTMLElement): (change: EditorChange) => void {
  let before = marksOn(controller);
  return (change) => {
    const after = marksOn(controller);
    const message = formatAnnouncement(change, before, after);
    before = after;
    const active = surface.ownerDocument.activeElement;
    if (message === null || !active || !surface.contains(active)) return;
    // A live region reads a change of text, so the same words again get a trailing no-break space.
    region.textContent = region.textContent === message ? `${message}\u00a0` : message;
  };
}
