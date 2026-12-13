// Mod+K in the text box opens the link popover, as the toolbar's Link button does.
import type { EditorController } from "@molat/engine";
import { matchesShortcut } from "@ui-sdk/core";
import { findLinkPopover } from "./editor-element.ts";
import { canEditLink, linkHint } from "./formatting.ts";

type LinkPopover = Element & { edit(): void; controller?: unknown };

/**
 * The link popover that edits `controller`'s document for `host`: the one its `link-popover`
 * attribute names, else the page's `<molat-link-popover>` with the same controller.
 */
function linkPopoverFor(host: Element, controller: EditorController): LinkPopover | null {
  if (host.hasAttribute("link-popover")) return findLinkPopover(host);
  const root = host.getRootNode() as Document | ShadowRoot;
  for (const candidate of root.querySelectorAll<LinkPopover>("molat-link-popover")) {
    if (candidate.controller === controller && "edit" in candidate) return candidate;
  }
  return null;
}

/**
 * Opens `host`'s link popover on Mod+K in `surface`. With no popover for this editor the key is left to
 * the browser; where no link can go it is still taken, so it never jumps to the browser's search box.
 */
export function listenForLinkShortcut(host: Element, surface: HTMLElement, controller: EditorController): void {
  surface.addEventListener("keydown", (event) => {
    // Only from the text itself: a field inside a custom block keeps its own keys.
    if (event.target !== surface || event.defaultPrevented || event.isComposing || !matchesShortcut(event, linkHint.shortcut!)) return;
    const popover = linkPopoverFor(host, controller);
    if (!popover) return;
    event.preventDefault();
    if (canEditLink(controller)) popover.edit();
  });
}
