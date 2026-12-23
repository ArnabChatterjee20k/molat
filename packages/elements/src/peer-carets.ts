// Draws where the other people in a document are: a caret with their name, and a tint over what they have selected.
import { mapSelection, type Doc, type EditorChange, type EditorController, type Point, type Selection } from "@molat/engine";
import type { EditorView } from "@molat/view";

/** Someone else in the document. `peers` of an open realtime document has them in this form. */
export interface EditorPeer {
  /** One per connection or tab. */
  readonly peerId: string;
  /** Shown beside their caret, as text. */
  readonly name: string;
  /** Any CSS colour. One that can't be read is drawn grey. */
  readonly color: string;
  /** Where their caret is; null while they have none. */
  readonly caret: Point | null;
  /** What they have selected, when it is more than a caret. */
  readonly selection?: Selection | null;
}

/** How long a name stays after its person last moved or typed. */
export const PEER_NAME_DURATION = 2000;
/** The most people drawn: the list can be as long as others make it. */
const MAX_DRAWN_PEERS = 100;
/** The most selected blocks (cells, images) tinted for one person. */
const MAX_TINTED_BLOCKS = 200;
const MAX_NAME_LENGTH = 40;
/** What passes as a colour but takes it from elsewhere, or shows nothing: the caret would be invisible. */
const NOT_ITS_OWN_COLOR = /\\|--|\b(?:var|env|attr|if|inherit|initial|unset|revert|transparent)\b/i;
/** How close to a caret, in pixels, the mouse shows its name. */
const HOVER_DISTANCE = 6;

interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

interface DrawnPeer {
  readonly element: HTMLElement;
  readonly label: HTMLElement;
  readonly tints: HTMLElement[];
  /** The tint over their selected text, in browsers that can draw one. */
  readonly highlight: { readonly name: string; readonly ranges: Highlight } | null;
  selection: Selection | null;
  /** Where they were before the edits being told about now, carried through those `follow` has heard. */
  carried: Selection | null;
  hideName: ReturnType<typeof setTimeout> | undefined;
  /** Where the caret was drawn last, in the window. */
  caret: Box | null;
}

interface PeerPlace {
  readonly caret: Box | null;
  readonly text: Range | null;
  readonly blocks: readonly Box[];
}

let highlightCount = 0;

/**
 * A layer beside the text box, with the names in attributes, so nothing of it is in the text, copied or read out. It
 * stays in place by itself when the page scrolls, and is laid out again when the text, its size or a scroll position
 * inside the editor changes.
 */
export class PeerCarets {
  readonly #view: EditorView;
  readonly #controller: EditorController;
  readonly #layer: HTMLElement;
  /** Holds one ::highlight() rule per person. In the layer, so that it also works inside a shadow root. */
  readonly #tintStyles: HTMLStyleElement;
  readonly #drawn = new Map<string, DrawnPeer>();
  readonly #textChanges: MutationObserver | null;
  readonly #sizeChanges: ResizeObserver | null;
  readonly #listening = new AbortController();
  #frame = 0;
  /** The document everyone's place was last settled in. Another one now: an edit is being told to its listeners. */
  #settledDoc: Doc;
  /** The document the places last shown are in: edits up to it are already in them. */
  #shownDoc: Doc | null = null;

  constructor(host: HTMLElement, view: EditorView, controller: EditorController) {
    this.#view = view;
    this.#controller = controller;
    this.#settledDoc = controller.doc;
    const doc = host.ownerDocument;
    this.#layer = doc.createElement("div");
    this.#layer.className = "molat-peers";
    this.#layer.setAttribute("aria-hidden", "true");
    this.#tintStyles = doc.createElement("style");
    this.#layer.append(this.#tintStyles);
    host.append(this.#layer);

    const win = doc.defaultView;
    const layOut = () => this.#scheduleLayout();
    // Every way the text can be drawn differently: an edit, a block drawn as it comes near the window, a dragged column.
    this.#textChanges = win?.MutationObserver ? new win.MutationObserver(layOut) : null;
    this.#textChanges?.observe(view.dom, { childList: true, subtree: true, characterData: true, attributes: true });
    this.#sizeChanges = win?.ResizeObserver ? new win.ResizeObserver(layOut) : null;
    this.#sizeChanges?.observe(view.dom);
    const { signal } = this.#listening;
    // A wide table, or a text box that scrolls. Scroll events don't bubble.
    host.addEventListener("scroll", layOut, { capture: true, passive: true, signal });
    host.addEventListener("pointermove", (event) => this.#showNameAt(event), { passive: true, signal });
  }

  /**
   * Shows these people and nobody else, at their places in the document as it is now. Someone who moved gets their name
   * shown, but not when an edit moved them: `follow` can tell who made it.
   */
  show(peers: readonly EditorPeer[]): void {
    const present = new Set<string>();
    this.#shownDoc = this.#controller.doc;
    const isEditing = this.#shownDoc !== this.#settledDoc;
    if (isEditing) this.#settle();
    for (const peer of peers.slice(0, MAX_DRAWN_PEERS)) {
      present.add(peer.peerId);
      const known = this.#drawn.get(peer.peerId);
      const drawn = known ?? this.#add(peer);
      const selection = peer.selection ?? (peer.caret && { kind: "text", anchor: peer.caret, head: peer.caret });
      drawn.label.dataset.name = shownName(peer.name);
      this.#paint(drawn, peer.color);
      const hasMoved = !isSameSelection(drawn.selection, selection);
      drawn.selection = selection;
      if (!isEditing) drawn.carried = selection;
      if (hasMoved && (!isEditing || !known)) this.#showName(drawn);
    }
    for (const [peerId, drawn] of this.#drawn) if (!present.has(peerId)) this.#remove(peerId, drawn);
    this.#scheduleLayout();
  }

  /**
   * Carries everyone's place through an edit, so they stay on the same text until they are heard from again. The edit can
   * be in the places shown already: `show` may be called before or after this one.
   */
  follow(change: EditorChange): void {
    const { ops } = change.transaction;
    if (!change.docChanged) return;
    // Someone's other tab has the same actor, but its caret is another one.
    const isOwn = !change.isRemote && change.actor.id === this.#controller.actor.id && change.actor.kind === this.#controller.actor.kind;
    const isShown = this.#shownDoc === this.#controller.doc;
    this.#settle();
    for (const drawn of this.#drawn.values()) {
      let isTyping = false;
      for (const op of ops) {
        if (!isShown && drawn.selection) drawn.selection = mapSelection(drawn.selection, { op });
        if (!drawn.carried) continue;
        const head = drawn.carried.kind === "text" ? drawn.carried.head : null;
        if (!isOwn && head && (op.type === "insert_inline" || op.type === "remove_inline") && op.blockId === head.blockId) {
          isTyping ||= head.offset === (op.type === "insert_inline" ? op.offset : op.offset + op.length);
        }
        drawn.carried = mapSelection(drawn.carried, { op });
      }
      if (isTyping) this.#showName(drawn);
    }
  }

  /** Once every listener has heard of the edit. */
  #settle(): void {
    queueMicrotask(() => {
      this.#settledDoc = this.#controller.doc;
      for (const drawn of this.#drawn.values()) drawn.carried = drawn.selection;
    });
  }

  destroy(): void {
    if (this.#frame) cancelAnimationFrame(this.#frame);
    this.#listening.abort();
    this.#textChanges?.disconnect();
    this.#sizeChanges?.disconnect();
    for (const [peerId, drawn] of this.#drawn) this.#remove(peerId, drawn);
    this.#layer.remove();
  }

  #add(peer: EditorPeer): DrawnPeer {
    const doc = this.#layer.ownerDocument;
    const element = doc.createElement("div");
    element.className = "molat-peer";
    element.toggleAttribute("data-away", true);
    const label = doc.createElement("span");
    label.className = "molat-peer-name";
    element.append(label);
    this.#layer.append(element);
    const highlights = doc.defaultView?.CSS?.highlights;
    const highlight = highlights ? { name: `molat-peer-${++highlightCount}`, ranges: new doc.defaultView!.Highlight() } : null;
    if (highlight) highlights!.set(highlight.name, highlight.ranges);
    const drawn: DrawnPeer = { element, label, tints: [], highlight, selection: null, carried: null, hideName: undefined, caret: null };
    this.#drawn.set(peer.peerId, drawn);
    return drawn;
  }

  #remove(peerId: string, drawn: DrawnPeer): void {
    clearTimeout(drawn.hideName);
    drawn.element.remove();
    for (const tint of drawn.tints) tint.remove();
    if (drawn.highlight) {
      this.#layer.ownerDocument.defaultView?.CSS.highlights.delete(drawn.highlight.name);
      const rule = this.#tintRule(drawn.highlight.name);
      if (rule) this.#tintStyles.sheet!.deleteRule([...this.#tintStyles.sheet!.cssRules].indexOf(rule));
    }
    this.#drawn.delete(peerId);
  }

  /** The colour comes from someone else: it is only ever set as the value of a property, and only when it is a colour. */
  #paint(drawn: DrawnPeer, color: string): void {
    const css = this.#layer.ownerDocument.defaultView?.CSS;
    const isColor = typeof color === "string" && color.length <= 64 && css?.supports?.("color", color) === true && !NOT_ITS_OWN_COLOR.test(color);
    const shown = isColor ? color : "gray";
    const isPainted = drawn.element.style.getPropertyValue("--molat-peer-color") === shown;
    if (!isPainted) drawn.element.style.setProperty("--molat-peer-color", shown);
    if (!drawn.highlight) return;
    const { sheet } = this.#tintStyles;
    const { name } = drawn.highlight;
    // A style element that was moved in the page has lost its rules.
    const known = this.#tintRule(name);
    if (known && isPainted) return;
    const rule = known ?? (sheet && (sheet.cssRules[sheet.insertRule(`::highlight(${name}) {}`, sheet.cssRules.length)] as CSSStyleRule));
    rule?.style.setProperty("background-color", `color-mix(in srgb, ${shown} 25%, transparent)`);
  }

  #tintRule(name: string): CSSStyleRule | undefined {
    return [...(this.#tintStyles.sheet?.cssRules ?? [])].find((rule): rule is CSSStyleRule => (rule as CSSStyleRule).selectorText === `::highlight(${name})`);
  }

  #showName(drawn: DrawnPeer): void {
    drawn.element.toggleAttribute("data-named", true);
    clearTimeout(drawn.hideName);
    drawn.hideName = setTimeout(() => drawn.element.removeAttribute("data-named"), PEER_NAME_DURATION);
  }

  #showNameAt({ clientX: x, clientY: y, pointerType }: PointerEvent): void {
    if (pointerType !== "mouse") return;
    for (const drawn of this.#drawn.values()) {
      if (!drawn.caret) continue;
      const { left, top } = drawn.element.getBoundingClientRect();
      if (Math.abs(x - left) <= HOVER_DISTANCE && y >= top && y <= top + drawn.caret.bottom - drawn.caret.top) this.#showName(drawn);
    }
  }

  #scheduleLayout(): void {
    if (this.#frame || this.#drawn.size === 0) return;
    if (typeof requestAnimationFrame === "undefined") return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = 0;
      this.#layOut();
    });
  }

  /** Reads every place first, then writes styles, so the page lays out once. */
  #layOut(): void {
    const origin = this.#layer.getBoundingClientRect();
    const editor = this.#layer.parentElement!.getBoundingClientRect();
    const places = [...this.#drawn.values()].map((drawn) => ({ drawn, place: this.#placeOf(drawn.selection), nameWidth: drawn.label.offsetWidth, nameHeight: drawn.label.offsetHeight }));
    for (const { drawn, place, nameWidth, nameHeight } of places) {
      const { element, highlight, tints } = drawn;
      drawn.caret = place.caret;
      element.toggleAttribute("data-away", !place.caret);
      if (place.caret) {
        const { left, top, right, bottom } = place.caret;
        element.style.transform = `translate(${Math.round(left - origin.left)}px, ${Math.round(top - origin.top)}px)`;
        element.style.height = `${bottom - top}px`;
        // Selected blocks have a name, on their corner, and no caret.
        element.toggleAttribute("data-without-caret", right > left);
        element.toggleAttribute("data-name-below", top - nameHeight < editor.top);
        drawn.label.style.left = `${Math.min(0, editor.right - left - nameWidth)}px`;
      }
      highlight?.ranges.clear();
      if (place.text) highlight?.ranges.add(place.text);
      while (tints.length > place.blocks.length) tints.pop()!.remove();
      place.blocks.forEach((box, index) => {
        let tint = tints[index];
        if (!tint) {
          tint = tints[index] = this.#layer.ownerDocument.createElement("div");
          tint.className = "molat-peer-tint";
          this.#layer.append(tint);
        }
        tint.style.setProperty("--molat-peer-color", element.style.getPropertyValue("--molat-peer-color"));
        tint.style.transform = `translate(${box.left - origin.left}px, ${box.top - origin.top}px)`;
        tint.style.width = `${box.right - box.left}px`;
        tint.style.height = `${box.bottom - box.top}px`;
      });
    }
  }

  #placeOf(selection: Selection | null): PeerPlace {
    if (!selection) return { caret: null, text: null, blocks: [] };
    if (selection.kind === "blocks") {
      const blocks = selection.blockIds.slice(0, MAX_TINTED_BLOCKS).flatMap((id) => {
        const range = this.#view.drawnRangeOf({ kind: "blocks", blockIds: [id] });
        const element = range?.startContainer.childNodes[range.startOffset];
        if (element?.nodeType !== Node.ELEMENT_NODE) return [];
        const box = this.#visiblePart((element as Element).getBoundingClientRect(), element.parentElement);
        return box && box.right > box.left && box.bottom > box.top ? [box] : [];
      });
      return { caret: blocks[0] ?? null, text: null, blocks };
    }
    const { anchor, head } = selection;
    const isCaret = anchor.blockId === head.blockId && anchor.offset === head.offset;
    const caret = this.#view.drawnRangeOf({ kind: "text", anchor: head, head });
    const box = caret && caretBox(caret);
    return {
      caret: box && this.#visiblePart(box, elementOf(caret.startContainer)),
      text: isCaret ? null : this.#view.drawnRangeOf(selection),
      blocks: [],
    };
  }

  /** What shows of a box in `parent`, or null when it is scrolled out of a table or the text box. */
  #visiblePart(box: Box, parent: Element | null): Box | null {
    let { left, top, right, bottom } = box;
    const host = this.#layer.parentElement;
    for (let element = parent; element && element !== host; element = element.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(element);
      if (overflowX === "visible" && overflowY === "visible") continue;
      const clip = element.getBoundingClientRect();
      // A caret on the edge of the box shows.
      if (left > clip.right + 1 || right < clip.left - 1 || top >= clip.bottom || bottom <= clip.top) return null;
      [left, right] = [Math.max(left, Math.min(clip.left, right)), Math.min(right, Math.max(clip.right, left))];
      [top, bottom] = [Math.max(top, clip.top), Math.min(bottom, clip.bottom)];
    }
    return { left, top, right, bottom };
  }
}

/** The box of a caret, with no width. */
function caretBox(caret: Range): Box | null {
  const { startContainer: node, startOffset: offset } = caret;
  const isText = node.nodeType === Node.TEXT_NODE;
  const own = [...caret.getClientRects()].at(-1);
  if (own && own.height > 0) return atEdge(own, own.left);
  // On an empty line or beside an image a caret has no box. What comes after it has one, else what comes before.
  const near = caret.cloneRange();
  const next = isText ? node.nextSibling : node.childNodes[offset];
  if (isText && offset < (node as Text).length) near.setEnd(node, offset + 1);
  else if (next) near.selectNode(next);
  else if (offset > 0) near.setStart(node, offset - 1);
  const isAfter = near.endContainer === node && near.endOffset === offset;
  const rect = [...near.getClientRects()].at(isAfter ? -1 : 0) ?? elementOf(node)?.getBoundingClientRect();
  return rect ? atEdge(rect, isAfter ? rect.right : rect.left) : null;
}

const atEdge = ({ top, bottom }: DOMRect, left: number): Box => ({ left, right: left, top, bottom });

const elementOf = (node: Node): Element | null => (node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement);

/** Someone else's name on one short line. Cut before cleaning, so a long one costs no more. */
function shownName(name: string): string {
  const letters = Array.from(String(name).slice(0, MAX_NAME_LENGTH * 4).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim());
  return letters.length > MAX_NAME_LENGTH ? `${letters.slice(0, MAX_NAME_LENGTH - 1).join("").trimEnd()}…` : letters.join("") || "Someone";
}

function isSameSelection(a: Selection | null, b: Selection | null): boolean {
  if (a === b) return true;
  if (a?.kind === "text" && b?.kind === "text") {
    return a.anchor.blockId === b.anchor.blockId && a.anchor.offset === b.anchor.offset && a.head.blockId === b.head.blockId && a.head.offset === b.head.offset;
  }
  if (a?.kind === "blocks" && b?.kind === "blocks") return a.blockIds.length === b.blockIds.length && a.blockIds.every((id, index) => id === b.blockIds[index]);
  return false;
}
