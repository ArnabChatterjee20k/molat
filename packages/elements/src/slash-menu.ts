import { createBlockId, findPlace, type Attrs, type BlockDefinition, type BlockId, type Block, type EditorController, type RunOptions } from "@molat/engine";
import "@ui-sdk/web/file-input";
import "@ui-sdk/web/popover";
import "@ui-sdk/web/trigger-menu";
import { argsWith, canChoose, choose, customBlockChoices, slashChoices, type BlockChoice } from "./block-choices.ts";
import { define, EditorElement, setMarkup, uniqueId } from "./editor-element.ts";
import { followBlock, type BlockFollower } from "./block-follower.ts";
import { blockText, findBlock } from "./doc-reading.ts";
import { editorTextAdapter, queryRemoval } from "./editor-text-adapter.ts";
import { fileRules } from "./file-rules.ts";
import { escapeHtml } from "./formatting.ts";
import { icons } from "./icons.ts";
import { fitWidth, sizeLinkedImage, uploadFile, type ImageUploader } from "./image-upload.ts";
import { lastInputWasKeyboard, markInstant } from "./input-modality.ts";
import { addressProblem, isNetworkPath, linkProblem, normalizeHref, withHttps } from "./link-popover.ts";
import { selectionAnchor } from "./selection-anchor.ts";
import { focusText } from "./shown-views.ts";
import type { MolatTablePicker } from "./table-picker.ts";
import "./table-picker.ts";
import { canEdit, closeForReading, isReadOnly, runEdit } from "./read-only.ts";

/** The typed "/query" a choice replaces: where it is, and its text, to check it's still there when the choice runs. */
interface TypedQuery {
  readonly blockId: string;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

type TriggerMenuElement = HTMLElement & {
  triggers: unknown;
  editor: unknown;
  open: boolean;
  api: { setOpen(open: boolean): boolean };
};

type PopoverElement = HTMLElement & {
  open: boolean;
  api: { open(options?: { anchor?: unknown }): Promise<unknown>; close(): boolean };
};

const messages = {
  invalid: "That doesn't work here. Check what you entered and try again.",
  refused: "Couldn't insert that here.",
};

/**
 * `<molat-slash-menu>`: typing "/" in the editor lists the blocks it can become,
 * narrowed as you type. Keyboard first, and it opens and closes without animation.
 * Point it at the element people type in with `surface="id"` or the `surface` property (an element or an id).
 * Custom blocks with a `menu` entry, set through the `blocks` property, are listed after the built-ins.
 * An entry with an `input` (an embed's URL) asks for it in a small field at the caret, also unanimated.
 * The typed "/query" is removed by the chosen command itself, as the controller's actor, so one
 * undo takes back both. For an entry that asks for a value it stays until the value is submitted.
 * Image, Video, Audio and File also take a file when `assets` is set: it is uploaded there. An image can be
 * pasted too, and is inserted with its pixel size, so the page doesn't move when it loads.
 */
export class MolatSlashMenu extends EditorElement {
  protected static override readonly earlyProperties = ["controller", "surface", "blocks", "assets", "documentId"];

  #surface: HTMLElement | null = null;
  // Held from the start: without top-layer support ui-sdk moves open content to <body>.
  #items: HTMLElement[] = [];
  #list: HTMLElement | null = null;
  #blocks: readonly BlockDefinition[] = [];
  #choices: readonly BlockChoice[] = slashChoices;
  /** The choice whose value the prompt is asking for. */
  #asking: BlockChoice | null = null;
  /** The "/query" typed for the choice being asked about, removed when its value is submitted. */
  #askedQuery: TypedQuery | null = null;
  /** The block the file asked for goes in, instead of a new one. */
  #replaced: BlockId | null = null;
  readonly #anchor = selectionAnchor(() => this.controller);
  readonly #errorId = uniqueId("molat-slash-prompt-error");
  #assets: ImageUploader | null = null;
  #documentId = "";
  /** Counts uploads started: a chosen file's answer is dropped when the popover closed or another upload started. A pasted image is kept either way. */
  #uploadCount = 0;
  #pasteTarget: HTMLElement | null = null;
  #isComposing = false;
  #prompt!: { popover: PopoverElement; content: HTMLElement; input: HTMLInputElement; error: HTMLElement; file: HTMLElement; status: HTMLElement };

  /**
   * Where files are uploaded (a backend's `assets`). Without it, and without `assets` on the
   * `<molat-editor>` this menu is pointed at, Image, Video, Audio and File take a link only. A value set here wins over the editor's.
   */
  get assets(): ImageUploader | null {
    return this.#assets ?? this.#editorElement()?.assets ?? null;
  }

  set assets(assets: ImageUploader | null | undefined) {
    this.#assets = assets ?? null;
    this.#updateImageFile();
  }

  /** The id of the document the editor shows, passed to `assets` with each upload. Falls back to the `<molat-editor>`'s. */
  get documentId(): string {
    return this.#documentId || this.#editorElement()?.documentId || "";
  }

  /** The `<molat-editor>` this menu's surface is, or is inside. */
  #editorElement(): { assets: ImageUploader | null; documentId: string } | null {
    return (this.surface?.closest?.("molat-editor") as unknown as { assets: ImageUploader | null; documentId: string } | null) ?? null;
  }

  set documentId(documentId: string) {
    this.#documentId = documentId;
  }

  /** Whether the field asking for a menu entry's value is open. */
  get isAsking(): boolean {
    return this.#prompt?.popover.open ?? false;
  }

  /** Custom blocks (from `defineBlock`) to offer; those with a `menu` entry are listed. */
  get blocks(): readonly BlockDefinition[] {
    return this.#blocks;
  }

  set blocks(blocks: readonly BlockDefinition[]) {
    this.#blocks = blocks;
    const seen = new Set<string>();
    const custom = customBlockChoices(blocks).filter((choice) => !seen.has(choice.value) && seen.add(choice.value));
    this.#choices = [...slashChoices, ...custom];
    this.#renderCustomItems();
    // A field asking for an entry that's no longer offered closes.
    if (this.#asking && !this.#choices.some((choice) => choice.value === this.#asking!.value)) {
      this.#asking = null;
      this.#prompt?.popover.api.close();
    }
  }

  get surface(): HTMLElement | null {
    if (this.#surface) return this.#surface;
    const id = this.getAttribute("surface");
    return id ? ((this.getRootNode() as Document).getElementById?.(id) ?? null) : null;
  }

  /** An element, or the id of one: frameworks set a `surface="id"` prop as this property. */
  set surface(surface: HTMLElement | string | null) {
    if (typeof surface === "string") {
      this.#surface = null;
      this.setAttribute("surface", surface);
    } else {
      this.#surface = surface;
    }
    if (this.controller && this.isConnected) this.#connectEditor(this.controller);
  }

  /** Asks for another picture, video, sound or file for `block`, by link or file. The block keeps its caption, and an image its width and alt text. */
  replaceSource(block: Block): void {
    const choice = this.#choices.find((candidate) => candidate.value === block.type);
    if (!choice || !fileRules.has(block.type)) return;
    this.#ask({ ...choice, label: `Replace ${choice.label.toLowerCase()}` }, null);
    this.#replaced = block.id;
  }

  protected build(): void {
    setMarkup(this, `
      <ui-trigger-menu class="molat-slash-menu">
        <div class="molat-visually-hidden"><ui-trigger-menu-status></ui-trigger-menu-status></div>
        <ui-trigger-menu-content class="molat-popup molat-slash-menu-content" side-offset="6" collision-padding="8">
          <ui-trigger-menu-empty class="molat-slash-menu-empty">No matching blocks</ui-trigger-menu-empty>
          <ui-trigger-menu-list aria-label="Blocks"></ui-trigger-menu-list>
        </ui-trigger-menu-content>
      </ui-trigger-menu>
      <ui-popover class="molat-slash-prompt">
        <ui-popover-content class="molat-popup molat-slash-prompt-content" side="bottom" side-offset="6" collision-padding="8" final-focus="none">
          <form class="molat-prompt-form" novalidate>
            <input name="value" type="text" class="molat-prompt-input" autocomplete="off" autocapitalize="off" spellcheck="false" />
            <button type="submit" class="molat-button" aria-label="Insert">${icons.check}</button>
          </form>
          <p class="molat-prompt-error" id="${this.#errorId}" role="alert" hidden></p>
          <div class="molat-image-file" hidden>
            <ui-file-input>
              <ui-file-input-dropzone class="molat-image-dropzone" paste-target=".molat-prompt-input">
                <ui-file-input-trigger><button type="button" class="molat-image-choose"></button></ui-file-input-trigger>
                <span class="molat-image-hint">or drop or paste one here</span>
              </ui-file-input-dropzone>
            </ui-file-input>
            <p class="molat-image-status" role="status"></p>
          </div>
        </ui-popover-content>
      </ui-popover>
      <molat-table-picker popup-only></molat-table-picker>
    `);
    this.#prompt = {
      popover: this.querySelector("ui-popover")!,
      content: this.querySelector("ui-popover-content")!,
      input: this.querySelector(".molat-prompt-input")!,
      error: this.querySelector(".molat-prompt-error")!,
      file: this.querySelector(".molat-image-file")!,
      status: this.querySelector(".molat-image-status")!,
    };
    const fileInput = this.querySelector("ui-file-input")!;
    fileInput.addEventListener("valuechange", (event) => {
      const file = (event as CustomEvent<{ value?: readonly File[] }>).detail?.value?.[0];
      if (!file) return;
      void this.#insertFile(file, this.#askedQuery);
      // The same file can then be chosen again after a failure.
      (fileInput as HTMLElement & { api?: { clear?(): void } }).api?.clear?.();
    });
    fileInput.addEventListener("reject", (event) => {
      const rejected = (event as CustomEvent<{ value?: readonly { reasons?: readonly string[] }[] }>).detail?.value?.[0];
      const messages = fileRules.get(this.#asking?.value ?? "")?.messages;
      if (messages) this.#showError(rejected?.reasons?.includes("file-type") ? messages.type : messages.size);
    });
    this.#updateImageFile();
    this.querySelector("form")!.addEventListener("submit", (event) => {
      event.preventDefault();
      this.#submit();
    });
    this.#prompt.input.addEventListener("input", () => this.#showError(null));
    this.#prompt.popover.addEventListener("openchange", (event) => {
      const { value, reason } = (event as CustomEvent).detail;
      if (value) return;
      markInstant(this.#prompt.content);
      this.#asking = null;
      this.#askedQuery = null;
      this.#cancelUpload();
      if (reason === "escape-key" && this.controller) focusText(this.controller);
    });
    this.#list = this.querySelector("ui-trigger-menu-list");
    const list = this.#list!;
    setMarkup(list, this.#choices.map(itemMarkup).join(""));
    this.#items = [...list.querySelectorAll<HTMLElement>("ui-trigger-menu-item")];
    if (this.controller) this.#updateItems(this.controller);
    const menu = this.#menu();
    menu.triggers = [{ char: "/" }];
    menu.addEventListener("itemselect", (event) => {
      const detail = (event as CustomEvent<{ value: string; match: { start: number; end: number }; preventDefault(): void }>).detail;
      const controller = this.controller;
      const choice = this.#choices.find((candidate) => candidate.value === detail.value);
      if (!controller || !choice) return;
      // The command removes the "/query" itself (in the same undo step), so the menu inserts nothing.
      detail.preventDefault();
      const query = typedQuery(controller, detail.match);
      if (choice.value === "table") this.#tablePicker().openAt(removing(query));
      else if (choice.input) this.#ask(choice, query);
      else choose(controller, choice, removing(query), query?.text.replace(/^\//, ""));
    });
  }

  protected update(controller: EditorController): void {
    this.#tablePicker().controller = controller;
    if (isReadOnly(controller)) {
      // Without its editor the menu would stay as it is.
      if (this.#menu().open) this.#menu().api.setOpen(false);
      this.#menu().editor = undefined;
      closeForReading(controller, this.#prompt.popover, this.#prompt.content);
    } else if (!this.#menu().editor) this.#connectEditor(controller);
    this.#updateItems(controller);
  }

  #updateItems(controller: EditorController): void {
    this.#items.forEach((item, index) => item.toggleAttribute("disabled", !canChoose(controller, this.#choices[index]!)));
  }

  /**
   * Brings the custom-block items in line with `#choices`, leaving the built-in items alone.
   * ui-sdk drops a removed item's value later, not at once, so an item that is removed and
   * written again with the same value in one task counts twice and breaks keyboard
   * navigation. Items whose value stays are therefore updated in place, never replaced.
   */
  #renderCustomItems(): void {
    const list = this.#list;
    if (!list) return;
    const builtIns = this.#items.slice(0, slashChoices.length);
    const previous = new Map(this.#items.slice(slashChoices.length).map((item) => [item.getAttribute("value"), item]));
    const custom = this.#choices.slice(slashChoices.length).map((choice) => {
      const kept = previous.get(choice.value);
      previous.delete(choice.value);
      if (!kept) return itemFrom(list, choice);
      kept.setAttribute("label", choice.label);
      kept.setAttribute("keywords", choice.keywords.join(","));
      kept.querySelector(".molat-glyph")!.textContent = choice.glyph;
      kept.querySelector(".molat-slash-menu-label")!.textContent = choice.label;
      return kept;
    });
    for (const stale of previous.values()) stale.remove();
    // Append only what is out of order, so kept items aren't moved (a move reconnects them).
    let after: Element | null = builtIns.at(-1) ?? null;
    for (const item of custom) {
      const next: Element | null = after ? after.nextElementSibling : list.firstElementChild;
      if (next !== item) list.insertBefore(item, next);
      after = item;
    }
    this.#items = [...builtIns, ...custom];
    if (this.controller) this.#updateItems(this.controller);
  }

  #ask(choice: BlockChoice, query: TypedQuery | null, keepsFocus = false): void {
    const { popover, content, input } = this.#prompt;
    const label = choice.input!.label;
    this.#asking = choice;
    this.#askedQuery = query;
    this.#replaced = null;
    // A popover opened to report a background failure leaves focus in the text.
    if (keepsFocus) content.setAttribute("initial-focus", "none");
    else content.removeAttribute("initial-focus");
    content.setAttribute("aria-label", choice.label);
    input.setAttribute("aria-label", label);
    input.placeholder = label;
    input.inputMode = isAddress(choice) ? "url" : "text";
    input.value = "";
    this.#showError(null);
    // A popover that takes a file grows from its trigger; a field for any other entry follows the menu, so never moves.
    content.toggleAttribute("data-image", fileRules.has(choice.value));
    markInstant(content);
    this.#cancelUpload();
    this.#updateImageFile();
    const wasOpen = popover.open;
    void popover.api.open({ anchor: this.#anchor });
    // Whoever asks for the field gets the focus in it at once. The popover would move it a frame later, and not at all
    // when it was already open to report a failure: what is typed until then would go into the text. Opened by touch it
    // is left to the popover, which keeps the on-screen keyboard down.
    if (!keepsFocus && (wasOpen || lastInputWasKeyboard())) input.focus({ preventScroll: true });
  }

  /** Shows the file option for a block that shows a file, while there is somewhere to upload to. */
  #updateImageFile(): void {
    const prompt = this.#prompt;
    if (!prompt) return;
    const rule = fileRules.get(this.#asking?.value ?? "");
    prompt.file.hidden = !(this.assets && rule);
    if (!rule) return;
    const field = prompt.file.querySelector("ui-file-input")!;
    if (rule.accept.length > 0) field.setAttribute("accept", rule.accept.join(","));
    else field.removeAttribute("accept");
    field.setAttribute("max-size", String(rule.maxBytes));
    prompt.file.querySelector(".molat-image-choose")!.textContent = rule.uploadLabel;
  }

  /** Forgets the upload in flight: its answer is dropped, and the status clears. */
  #cancelUpload(): void {
    this.#uploadCount++;
    this.#setUploading(false);
  }

  #setUploading(isUploading: boolean): void {
    const { file, status } = this.#prompt;
    file.setAttribute("aria-busy", String(isUploading));
    status.textContent = isUploading ? "Uploading…" : "";
  }

  /** The "/query" asked about, unless someone changed it while the popover was open. */
  #queryStillThere(controller: EditorController, asked: TypedQuery | null): TypedQuery | null {
    return asked && blockText(findBlock(controller.doc, asked.blockId)).slice(asked.start, asked.end) === asked.text ? asked : null;
  }

  /**
   * Uploads a file and inserts the block that shows it; a problem shows in the popover, which stays open.
   * A chosen file is dropped when the popover closes before the upload finishes (and removed from the store
   * when the uploader can). A pasted image (`pasted` follows its block) keeps uploading and goes in at that
   * place, even after the popover closed; a problem then reopens the popover with the message.
   */
  async #insertFile(file: File, asked: TypedQuery | null, pasted: BlockFollower | null = null): Promise<void> {
    const controller = this.controller;
    const assets = this.assets;
    const type = this.#asking?.value ?? "";
    const rule = fileRules.get(type);
    if (!controller || !assets || !rule) {
      pasted?.stop();
      return;
    }
    const documentId = this.documentId;
    const replaced = this.#replaced;
    const count = ++this.#uploadCount;
    this.#showError(null);
    this.#setUploading(true);
    const result = await uploadFile(assets, documentId, file, type, rule);
    const anchorId = pasted?.blockId ?? null;
    pasted?.stop();
    // Whether the popover still waits for this upload.
    const isShown = count === this.#uploadCount;
    if (isShown) this.#setUploading(false);
    if (!result.ok) {
      if (isShown) this.#showError(result.message);
      else if (pasted) this.#reportBackgroundFailure(result.message);
      return;
    }
    const { attrs } = result;
    if (!isShown && !pasted) {
      forgetUpload(assets, attrs.src, documentId);
      return;
    }
    const isInserted = replaced ? replaceFile(controller, replaced, { ...rule.outdated, ...attrs }) : pasted ? this.#insertPasted(controller, anchorId, attrs) : runEdit(controller, "insertAtom", { type, attrs }, removing(this.#queryStillThere(controller, asked))).ok;
    if (!isInserted) {
      forgetUpload(assets, attrs.src, documentId);
      if (isShown) this.#showError(messages.refused);
      else this.#reportBackgroundFailure(messages.refused);
      return;
    }
    if (!isShown) return;
    this.#asking = null;
    this.#askedQuery = null;
    markInstant(this.#prompt.content);
    this.#prompt.popover.api.close();
    focusText(controller);
  }

  /** Puts a pasted image where it was pasted: at the caret while it is still there, else after the block it was pasted into (or the nearest left). */
  #insertPasted(controller: EditorController, anchorId: BlockId | null, attrs: Attrs): boolean {
    const selection = controller.selection;
    if (anchorId !== null && selection.kind === "text" && selection.head.blockId === anchorId) return runEdit(controller, "insertAtom", { type: "image", attrs }).ok;
    return insertImageAfter(controller, anchorId, attrs);
  }

  /**
   * Shows why an upload that finished after the popover closed failed. A popover that is already open keeps its
   * own upload and field and shows the message in its error line; otherwise the Image popover opens with the
   * message, without taking focus from the text.
   */
  #reportBackgroundFailure(message: string): void {
    if (this.controller && isReadOnly(this.controller)) return;
    if (this.#asking) {
      this.#showError(message);
      return;
    }
    const choice = this.#choices.find((candidate) => candidate.value === "image");
    if (!choice?.input) return;
    this.#ask(choice, null, true);
    this.#showError(message);
  }

  /**
   * An image pasted into the editor is uploaded and inserted at the caret. The paste is left alone (the
   * view handles it as usual) unless there is somewhere to upload to, an image block can go at the caret,
   * and the clipboard holds a picture and no text. The view's own guards apply too: no composition, and
   * not from a field inside the editor, like an input in a custom block.
   */
  readonly #onPaste = (event: Event): void => {
    const data = (event as ClipboardEvent).clipboardData;
    const controller = this.controller;
    const surface = this.#pasteTarget;
    if (!this.assets || !controller || !data || !surface || this.#isComposing || isViewComposing(surface)) return;
    if (isPasteForOtherElement(event, surface)) return;
    const file = [...(data.files ?? [])].find((candidate) => candidate.type.startsWith("image/"));
    // Text on the clipboard with the picture (cells copied from a sheet) pastes as text.
    if (!file || data.getData("text/plain")) return;
    const choice = this.#choices.find((candidate) => candidate.value === "image");
    if (!choice || !canEdit(controller, "insertAtom", { type: "image", attrs: { src: "https://example.com/image" } })) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.#ask(choice, null);
    const selection = controller.selection;
    const anchorId = selection.kind === "text" ? selection.head.blockId : (selection.blockIds[selection.blockIds.length - 1] ?? null);
    void this.#insertFile(file, null, followBlock(controller, anchorId));
  };

  readonly #onCompositionStart = (): void => {
    this.#isComposing = true;
  };

  readonly #onCompositionEnd = (): void => {
    this.#isComposing = false;
  };

  /** Runs the choice's command with the typed value. Empty closes; a refusal keeps the field open. */
  #submit(): void {
    const controller = this.controller;
    const choice = this.#asking;
    if (!controller || !choice?.input) return;
    const typed = this.#prompt.input.value.trim();
    // A URL typed without its scheme ("youtu.be/…") gets https://, as in the link popover.
    const rule = fileRules.get(choice.value);
    const value = rule ? imageSource(typed) : isAddress(choice) ? normalizeHref(typed) : typed;
    // An address the link rules refuse never reaches the command, which may not check it again.
    if (value === null) {
      this.#showError(linkProblem(typed) ?? messages.invalid);
      return;
    }
    const problem = rule ? addressProblem(typed, value) : null;
    if (problem !== null) {
      this.#showError(problem);
      return;
    }
    if (value !== "") {
      const args = argsWith(choice, value);
      if (!args) {
        this.#showError(choice.refusedValueMessage ?? messages.invalid);
        return;
      }
      // The "/query" goes with the value, unless someone changed it while the field was open.
      const query = this.#queryStillThere(controller, this.#askedQuery);
      const insertedImage = choice.value === "image" ? watchInsertedImage(controller) : null;
      const replaced = this.#replaced;
      const width = replaced ? findBlock(controller.doc, replaced)?.attrs?.width : undefined;
      const result = replaced ? runEdit(controller, "setBlockAttrs", { blockId: replaced, attrs: { ...rule?.outdated, src: value } }) : runEdit(controller, choice.command, args, removing(query));
      const imageId = insertedImage && (insertedImage.stop() ?? replaced);
      if (!result.ok) {
        this.#showError(result.error.code === "invalid_arguments" ? messages.invalid : messages.refused);
        return;
      }
      // The page doesn't wait for the size: it is set on the block once the picture has loaded.
      if (imageId) void sizeLinkedImage(controller, imageId, typeof width === "number" ? width : undefined);
    }
    this.#asking = null;
    this.#askedQuery = null;
    markInstant(this.#prompt.content);
    this.#prompt.popover.api.close();
    focusText(controller);
  }

  #showError(message: string | null): void {
    const { input, error } = this.#prompt;
    error.hidden = message === null;
    error.textContent = message ?? "";
    if (message !== null) {
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", this.#errorId);
    } else {
      input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-describedby");
    }
  }

  protected override release(): void {
    const menu = this.#menu();
    if (menu) menu.editor = undefined;
    this.#unwatchPaste();
  }

  #unwatchPaste(): void {
    const surface = this.#pasteTarget;
    surface?.removeEventListener("paste", this.#onPaste, true);
    surface?.removeEventListener("compositionstart", this.#onCompositionStart, true);
    surface?.removeEventListener("compositionend", this.#onCompositionEnd, true);
    this.#pasteTarget = null;
    this.#isComposing = false;
  }

  #connectEditor(controller: EditorController): void {
    const surface = this.surface;
    const menu = this.#menu();
    if (!surface || !menu) return;
    if (this.#pasteTarget !== surface) {
      this.#unwatchPaste();
      surface.addEventListener("paste", this.#onPaste, true);
      surface.addEventListener("compositionstart", this.#onCompositionStart, true);
      surface.addEventListener("compositionend", this.#onCompositionEnd, true);
      this.#pasteTarget = surface;
    }
    if (!isReadOnly(controller)) menu.editor = editorTextAdapter(controller, surface);
  }

  #tablePicker(): MolatTablePicker {
    return this.querySelector("molat-table-picker") as MolatTablePicker;
  }

  #menu(): TriggerMenuElement {
    return this.querySelector("ui-trigger-menu") as TriggerMenuElement;
  }
}

/** Whether the value a choice asks for is an address: an input marked `isAddress` or named "url", or the source of a built-in block that shows a file. */
function isAddress(choice: BlockChoice): boolean {
  return choice.input?.isAddress === true || choice.input?.name === "url" || fileRules.has(choice.value);
}

/**
 * An image source with https:// added when it starts with two slashes or with a host and a path ("example.com/cat.png",
 * "localhost:3000/cat.png"). Anything else stays as typed: "images/cat.png" and "cat.png" name a
 * file next to the page far more often than a host.
 */
function imageSource(typed: string): string {
  // "//host/cat.png" names another host: https: is added, as for a link. One with no host stays as typed,
  // and the image check refuses it with the image message.
  if (isNetworkPath(typed)) return withHttps(typed.slice(2)) ?? typed;
  return /^(localhost|[a-z0-9-]+(\.[a-z0-9-]+)+)(:\d+)?\//i.test(typed) ? `https://${typed}` : typed;
}

/** Whether the editor's view is composing: it knows in EditContext mode too, where there are no composition events. */
function isViewComposing(surface: HTMLElement): boolean {
  const editor = surface.closest("molat-editor") as (HTMLElement & { view?: { isComposing?: boolean } | null }) | null;
  return editor?.view?.isComposing === true;
}

/**
 * Whether a paste came from something inside the surface that takes it itself: a form field, or the
 * element of a custom atom block (a field in its shadow root counts, so this reads the whole event path).
 * The same rule as the view's, which leaves these pastes alone.
 */
function isPasteForOtherElement(event: Event, surface: HTMLElement): boolean {
  // The menu may be pointed at the <molat-editor> rather than its text box: the text box (contenteditable when the
  // view doesn't use EditContext) is the editor's own text, not another element.
  const textBox = (surface.closest("molat-editor") as (HTMLElement & { view?: { dom?: Element } | null }) | null)?.view?.dom ?? null;
  for (const target of event.composedPath()) {
    if (target === surface || target === textBox) return false;
    if (!(target instanceof Element)) continue;
    if (target.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return true;
    if (target.hasAttribute("data-block-id") && target.localName.includes("-") && target.getAttribute("contenteditable") === "false") return true;
  }
  return false;
}

/** The text at `range` in the caret's block, when the caret is in one text block. */
function typedQuery(controller: EditorController, range: { readonly start: number; readonly end: number }): TypedQuery | null {
  const selection = controller.selection;
  if (selection.kind !== "text" || selection.anchor.blockId !== selection.head.blockId) return null;
  const blockId = selection.head.blockId;
  const text = blockText(findBlock(controller.doc, blockId)).slice(range.start, range.end);
  return text.length === range.end - range.start ? { blockId, start: range.start, end: range.end, text } : null;
}

/** Starts listening for the image block the next change inserts; `stop` ends it and returns that block's id, if any. */
function watchInsertedImage(controller: EditorController): { stop(): BlockId | null } {
  let imageId: BlockId | null = null;
  const unsubscribe = controller.subscribe((change) => {
    for (const op of change.transaction.ops) if (imageId === null && op.type === "insert_block" && op.block.type === "image") imageId = op.block.id;
  });
  return {
    stop() {
      unsubscribe();
      return imageId;
    },
  };
}

/** Puts another file in a block; a picture keeps the width it is shown at. Returns whether it did. */
function replaceFile(controller: EditorController, blockId: BlockId, attrs: Attrs): boolean {
  const shown = findBlock(controller.doc, blockId)?.attrs?.width;
  const { width, height } = attrs;
  const size = typeof width === "number" && typeof height === "number" ? fitWidth({ width, height }, typeof shown === "number" ? shown : undefined) : {};
  return runEdit(controller, "setBlockAttrs", { blockId, attrs: { ...attrs, ...size } }).ok;
}

/** Inserts an image block after the block `anchorId` (or after its nearest ancestor that takes one), else at the end of the document. */
function insertImageAfter(controller: EditorController, anchorId: BlockId | null, attrs: Attrs): boolean {
  if (isReadOnly(controller)) return false;
  const doc = controller.doc;
  const block: Block = { id: createBlockId((candidate) => findBlock(doc, candidate) !== undefined), type: "image", attrs };
  const places: { parentId: BlockId | null; index: number }[] = [];
  for (let id = anchorId; id !== null; ) {
    const place = findPlace(doc, id);
    if (!place) break;
    places.push({ parentId: place.parentId, index: place.index + 1 });
    id = place.parentId;
  }
  places.push({ parentId: null, index: doc.blocks.length });
  return places.some((place) => controller.apply({ ops: [{ type: "insert_block", ...place, block }], actor: controller.actor, selectionBefore: controller.selection }).ok);
}

/** Asks the store to delete an upload that no document refers to. A store that can't, or a failure, leaves it there. */
function forgetUpload(assets: ImageUploader, url: string, documentId: string): void {
  if (!assets.remove) return;
  void Promise.resolve()
    .then(() => assets.remove!(url, { documentId }))
    .catch(() => {});
}

/** Run options that remove the typed query first, in the same undo step. */
function removing(query: TypedQuery | null): RunOptions {
  return query ? { before: queryRemoval(query.blockId, query) } : {};
}

/** One item's markup. Labels, keywords and icons come from app code, so all of it is escaped. */
function itemMarkup(choice: BlockChoice): string {
  return `
    <ui-trigger-menu-item value="${escapeHtml(choice.value)}" label="${escapeHtml(choice.label)}" keywords="${escapeHtml(choice.keywords.join(","))}">
      <ui-trigger-menu-item-icon><span class="molat-glyph">${escapeHtml(choice.glyph)}</span></ui-trigger-menu-item-icon><span class="molat-slash-menu-label">${escapeHtml(choice.label)}</span>
    </ui-trigger-menu-item>`;
}

function itemFrom(list: Element, choice: BlockChoice): HTMLElement {
  const template = list.ownerDocument.createElement("template");
  template.innerHTML = itemMarkup(choice);
  return template.content.querySelector("ui-trigger-menu-item")!;
}

define("molat-slash-menu", MolatSlashMenu);

declare global {
  interface HTMLElementTagNameMap {
    "molat-slash-menu": MolatSlashMenu;
  }
}
