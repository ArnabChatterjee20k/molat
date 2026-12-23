// What works on a selected image itself: the handles that resize it, the line its caption is typed in, and the
// field for its alt text. A video, a sound and a file share the caption line, and a file the field, for its name.
// Loaded when one of them is first selected.
//
// It imports types only, and is handed what it shares with the rest: importing it here would make the bundler split
// those modules out of the main file, which costs every page more than this file saves.
import type { Attrs, BlockId } from "@molat/engine";
import type { BlockTools, MolatBlockMenu, ShownBlock } from "./block-menu.ts";
import type { imageToolParts } from "./image-options.ts";

/** The narrowest an image is made, in pixels: its handles and menu button still fit. */
const MIN_WIDTH = 48;
/** How far an arrow key moves the edge, and with Shift. */
const STEP = 10;
const LARGE_STEP = 50;

/** What the field beside the block can be asked for: the attr it sets, and its words. */
const fields: Readonly<Record<string, { readonly label: string; readonly placeholder: string; readonly hint: string }>> = {
  alt: { label: "Alt text", placeholder: "Describe the image", hint: "Read out to people who can't see the image." },
  name: { label: "File name", placeholder: "Name the file", hint: "The name shown for the file." },
};

/** The widest an image can be made: its column, or its whole table, as a cell is only as wide as what is in it. */
const widest = (element: HTMLElement): number => element.closest(".molat-table")?.clientWidth ?? element.clientWidth;

type Popover = HTMLElement & { open: boolean; api: { open(options: { anchor: Element }): unknown; close(): unknown } };

export function imageTools(menu: MolatBlockMenu, parts: typeof imageToolParts): BlockTools {
  const { closeForReading, focusText, icons, imageAlign, imageCaption, markInstant, mediaName, runEdit, setMarkup } = parts;
  const box = menu.ownerDocument.createElement("div");
  box.className = "molat-image-tools";
  setMarkup(box, `
    <div class="molat-image-frame" hidden>
      <span class="molat-image-handle" data-side="left"></span>
      <span class="molat-image-handle" data-side="right" role="slider" tabindex="0" aria-label="Image width"></span>
    </div>
    <textarea class="molat-image-caption" rows="1" aria-label="Caption" placeholder="Write a caption" hidden></textarea>
    <ui-popover>
      <ui-popover-content class="molat-popup molat-slash-prompt-content molat-image-alt" data-image side="bottom" side-offset="6" collision-padding="8" final-focus="none">
        <form class="molat-prompt-form">
          <input class="molat-prompt-input" autocomplete="off" />
          <button type="submit" class="molat-button" aria-label="Save">${icons.check}</button>
        </form>
        <p class="molat-image-hint"></p>
      </ui-popover-content>
    </ui-popover>
  `);
  menu.append(box);
  const frame = box.querySelector<HTMLElement>(".molat-image-frame")!;
  const slider = box.querySelector<HTMLElement>("[role=slider]")!;
  const field = box.querySelector("textarea")!;
  const popover = box.querySelector("ui-popover") as Popover;
  const popup = box.querySelector("ui-popover-content") as HTMLElement;
  const textInput = box.querySelector("input")!;

  let at: ShownBlock | null = null;
  /** The size being tried out on the picture, before it is saved. */
  let sizing: { readonly id: BlockId; readonly img: HTMLElement; readonly before: number; readonly shape: number; width: number } | null = null;
  let captioning: { readonly id: BlockId; readonly before: string } | null = null;
  let writing: { readonly id: BlockId; readonly attr: string } | null = null;

  const set = (blockId: BlockId, attrs: Attrs) => {
    if (menu.controller) runEdit(menu.controller, "setBlockAttrs", { blockId, attrs });
  };
  const shownWidth = () => at?.element.querySelector("img")?.getBoundingClientRect().width ?? 0;
  const backToText = () => {
    if (menu.controller) focusText(menu.controller);
  };

  // ---- Size ----

  const resizeTo = (width: number) => {
    if (!at) return;
    if (!sizing) {
      const img = at.element.querySelector("img")!;
      const { width: before, height } = img.getBoundingClientRect();
      if (!before) return;
      sizing = { id: at.block.id, img, before, shape: height / before, width: before };
    }
    const most = widest(at.element);
    sizing.width = Math.round(Math.max(Math.min(MIN_WIDTH, most), Math.min(width, most)));
    sizing.img.style.width = `${sizing.width}px`;
    // A table cell gives it what it can.
    const { width: drawn } = sizing.img.getBoundingClientRect();
    if (drawn > 0) sizing.width = Math.min(sizing.width, Math.round(drawn));
    menu.relayout();
  };
  const endResize = (saves: boolean) => {
    if (!sizing) return;
    const { id, img, before, shape, width } = sizing;
    sizing = null;
    img.style.width = "";
    if (saves && width !== Math.round(before)) set(id, { width, height: Math.max(1, Math.round(width * shape)) });
    menu.relayout();
  };

  frame.addEventListener("pointerdown", (event) => {
    const handle = event.target as HTMLElement;
    const side = handle.dataset.side;
    if (!side || !at || event.button !== 0) return;
    // Focus, and so the selection, stays in the text.
    event.preventDefault();
    endResize(true);
    const start = event.clientX;
    const width = shownWidth();
    // A centered image grows on both sides, so its edge stays under the pointer.
    const factor = (side === "left" ? -1 : 1) * (imageAlign(at.block.attrs) === "center" ? 2 : 1);
    const ending = new AbortController();
    const end = (saves: boolean) => {
      ending.abort();
      endResize(saves);
    };
    handle.setPointerCapture(event.pointerId);
    const listen = <E extends Event>(target: EventTarget, type: string, listener: (event: E) => void) =>
      target.addEventListener(type, listener as EventListener, { signal: ending.signal, capture: true });
    listen<PointerEvent>(handle, "pointermove", ({ clientX }) => resizeTo(width + (clientX - start) * factor));
    listen(handle, "pointerup", () => end(true));
    listen(handle, "pointercancel", () => end(false));
    listen<KeyboardEvent>(window, "keydown", (key) => {
      if (key.key !== "Escape") return;
      key.preventDefault();
      key.stopPropagation();
      end(false);
    });
  });
  slider.addEventListener("keydown", (event) => {
    if (!at || event.ctrlKey || event.metaKey || event.altKey) return;
    const width = shownWidth();
    const step = event.shiftKey ? LARGE_STEP : STEP;
    const { key } = event;
    if (key === "ArrowRight" || key === "ArrowUp") resizeTo(width + step);
    else if (key === "ArrowLeft" || key === "ArrowDown") resizeTo(width - step);
    else if (key === "Home") resizeTo(0);
    else if (key === "End") resizeTo(Infinity);
    else if (key === "Enter" || key === "Escape") {
      endResize(key === "Enter");
      backToText();
    } else return;
    event.preventDefault();
  });
  slider.addEventListener("blur", () => endResize(true));

  // ---- Caption ----

  /** Draws what is typed in the image's own caption line, unseen, so the text below makes room for it. */
  const drawCaption = () => {
    if (!captioning || !at) return;
    const { element } = at;
    let line = element.querySelector<HTMLElement>("figcaption");
    if (!line) element.append((line = element.ownerDocument.createElement("figcaption")));
    const text = field.value || field.placeholder;
    if (line.textContent !== text) line.textContent = text;
    line.style.visibility = "hidden";
    const { left, top, width, height } = line.getBoundingClientRect();
    Object.assign(field.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`, font: getComputedStyle(line).font, textAlign: element.style.textAlign });
  };
  const endCaption = (saves: boolean) => {
    if (!captioning) return;
    const { id, before } = captioning;
    captioning = null;
    field.hidden = true;
    // The image shows the caption it has, which someone else may have changed meanwhile.
    const line = at?.element.querySelector<HTMLElement>("figcaption");
    const shown = imageCaption(at?.block.attrs);
    if (shown && line) {
      line.textContent = shown;
      line.style.visibility = "";
    } else line?.remove();
    const text = field.value.replace(/\s+/g, " ").trim();
    if (saves && text !== before) set(id, { caption: text || null });
  };
  field.addEventListener("input", () => {
    drawCaption();
    menu.relayout();
  });
  field.addEventListener("blur", () => endCaption(true));
  field.addEventListener("keydown", (event) => {
    if (event.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
    event.preventDefault();
    endCaption(true);
    backToText();
  });

  // ---- Alt text and a name ----

  popover.addEventListener("openchange", (event) => {
    const { value, reason } = (event as CustomEvent).detail;
    markInstant(popup);
    if (!value && reason === "escape-key") backToText();
  });
  box.querySelector("form")!.addEventListener("submit", (event) => {
    event.preventDefault();
    if (writing) set(writing.id, { [writing.attr]: textInput.value.trim() || null });
    popover.api.close();
    backToText();
  });

  return {
    show(shown) {
      if (shown?.block.id !== at?.block.id) {
        // Another block, or none: what was being tried or typed belongs to the one before.
        const hadFocus = box.contains(box.ownerDocument.activeElement);
        endResize(false);
        endCaption(false);
        if (menu.controller) closeForReading(menu.controller, popover, popup);
        if (hadFocus) backToText();
      }
      at = shown;
      const img = shown?.element.querySelector("img");
      frame.hidden = !img;
      if (!shown) return;
      if (!img) return drawCaption();
      const { left, top, width, height } = img.getBoundingClientRect();
      Object.assign(frame.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
      const most = widest(shown.element);
      for (const [name, value] of [["min", Math.min(MIN_WIDTH, most)], ["max", most], ["now", Math.round(width)]] as const) slider.setAttribute(`aria-value${name}`, String(value));
      slider.setAttribute("aria-valuetext", `${Math.round(width)} pixels`);
      drawCaption();
    },
    start(edit, typed) {
      if (!at) return;
      const { block, element } = at;
      // Without a change to it, the text is the one it had then, and someone else may have changed it since.
      const early = () => (typed && typed.value !== typed.defaultValue ? typed.value : null);
      /** Selects what was selected, unless the text is another one now. */
      const select = (shown: HTMLInputElement | HTMLTextAreaElement) => {
        if (typed && (early() !== null || shown.value === typed.defaultValue)) shown.setSelectionRange(typed.selectionStart, typed.selectionEnd);
      };
      if (edit === "size") slider.focus({ preventScroll: true });
      else if (edit === "play") {
        const player = element.querySelector<HTMLMediaElement>("video, audio");
        // One that can't be played says so itself.
        if (player?.paused) player.play().catch(() => {});
        else player?.pause();
      } else if (edit === "download") element.querySelector<HTMLElement>(".molat-file-download")?.click();
      else if (edit === "caption") {
        endCaption(true);
        captioning = { id: block.id, before: imageCaption(block.attrs) };
        field.value = early() ?? captioning.before;
        field.hidden = false;
        drawCaption();
        field.focus();
        select(field);
      } else {
        const { label, placeholder, hint } = fields[edit]!;
        writing = { id: block.id, attr: edit };
        const text = edit === "name" ? mediaName(block.attrs) : block.attrs?.[edit];
        textInput.value = typeof text === "string" ? text : "";
        textInput.placeholder = placeholder;
        for (const named of [popup, textInput]) named.setAttribute("aria-label", label);
        box.querySelector(".molat-image-hint")!.textContent = hint;
        markInstant(popup);
        typed?.addEventListener("blur", () => {
          // One line: the input would drop the breaks and join the words.
          textInput.value = early()?.replaceAll("\n", " ") ?? textInput.value;
          // The popover selects all of the text as it moves the focus: put the caret back after that.
          textInput.addEventListener("focus", () => queueMicrotask(() => select(textInput)), { once: true });
        });
        void popover.api.open({ anchor: element.querySelector(".molat-file") ?? frame });
      }
    },
  };
}
