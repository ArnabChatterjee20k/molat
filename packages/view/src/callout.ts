// A callout: a quiet tinted box with an icon for its tone beside its blocks.
import { calloutTone, calloutTones, type Block, type CalloutTone } from "@molat/engine";
import type { BlockRenderer } from "./render.ts";

/** The tone of a callout, on its element: what the stylesheet colors it by. */
export const CALLOUT_TONE_ATTR = "data-callout-tone";

const svgNamespace = "http://www.w3.org/2000/svg";

/** What each icon draws, in a 24 by 24 box with round 2-unit strokes. */
const iconPaths: Readonly<Record<CalloutTone, string>> = {
  note: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 11v5M12 8h.01",
  tip: "M9 18h6M10 21h4M8.5 14.5a6 6 0 1 1 7 0c-.6.5-1 1.2-1 2v1.5h-5v-1.5c0-.8-.4-1.5-1-2",
  important: "M4 5h16v12h-8l-4 4v-4H4zM12 8v3M12 14h.01",
  warning: "M12 4 2.5 20h19zM12 10v4M12 17h.01",
  caution: "M8 3h8l5 5v8l-5 5H8l-5-5V8zM12 8v4M12 16h.01",
};

export const renderCallout: BlockRenderer = (block, document) => {
  const dom = document.createElement("div");
  // The type and attrs are how a copy of it is read back.
  dom.dataset.type = "callout";
  dom.setAttribute("role", "note");
  const icon = document.createElement("span");
  icon.className = "molat-callout-icon";
  icon.contentEditable = "false";
  icon.setAttribute("aria-hidden", "true");
  const svg = document.createElementNS(svgNamespace, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  const path = document.createElementNS(svgNamespace, "path");
  svg.append(path);
  icon.append(svg);
  const body = document.createElement("div");
  dom.append(icon, body);

  const update = (shown: Block): boolean => {
    const tone = calloutTone(shown.attrs);
    dom.setAttribute(CALLOUT_TONE_ATTR, tone);
    dom.setAttribute("aria-label", calloutTones[tone]);
    // A tone this version doesn't know is shown as a note, and copied as it is.
    if (typeof shown.attrs?.tone === "string") dom.dataset.attrs = JSON.stringify({ tone: shown.attrs.tone });
    else delete dom.dataset.attrs;
    path.setAttribute("d", iconPaths[tone]);
    return true;
  };
  update(block);
  return { dom, contentDOM: body, update };
};
