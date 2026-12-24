import { setTaskBoxesDisabled, taskItemRenderer, type TaskBoxHost } from "./task-box.ts";
import { closedTogglesBetween, OpenToggles, setToggleButtonsReadOnly, showToggleOpen, toggleAround, type ToggleHost, toggleRenderer } from "./toggle.ts";
import { ATTRS_CHANGE_EVENT, checkSelection, COLUMNS, contentLength, contentText, copiedBlocks, createBlockId, findBlock, findPlace, findText, isTableCellType, mapSelection, mediaTypes, skipDeletedText } from "@molat/engine";
import type { Actor, Block, BlockDefinition, BlockId, Doc, EditorChange, EditorController, MolatError, Operation, Point, Rect, SchemaSpec, Selection, TextRange, Transaction } from "@molat/engine";
import { isPartlyInSight, keepInSight } from "./caret-in-sight.ts";
import { CodeColors } from "./code-colors.ts";
import { columnToward, type ShownColumn } from "./columns.ts";
import { INLINE_MATH, MATH_BLOCK, withMathAsTex } from "./math.ts";
import { mapCompositionRange, type CompositionRange } from "./composition.ts";
import { contentsEntryAt, ContentsLists, type ContentsHost } from "./contents.ts";
import { breaksIn, contentOf, contentOfCells, htmlOf, lettersIn, plainTextOf, removeReviewMarking, resolveAddresses, shownTextOf, withoutTouchedBlocks } from "./copied-text.ts";
import { attachEditContext, hasEditContext, type EditContextInput } from "./edit-context.ts";
import {
  compileKeymap,
  defaultKeymap,
  isApplePlatform,
  keyNameOf,
  markdownInputRules,
  normalizeKeyName,
  type InputRule,
  type KeyBinding,
  type Keymap,
} from "./keymap.ts";
import {
  GAP_ATTR,
  ATTRS_ATTR,
  BLOCK_ATTR,
  BlockTree,
  DEFERRED_ATTR,
  blockText,
  defaultAtomRenderers,
  defaultBlockRenderers,
  defaultMarkRenderers,
  estimatedHeight,
  sliceInlines,
  type AtomRenderer,
  type BlockRenderer,
  type CompositionPreview,
  type MarkRenderer,
} from "./render.ts";
import { isPlayer, isSelectingFile } from "./media.ts";
import { FoundText, scrollToRange, type FindInBlock } from "./found-text.ts";
import { fittingBlocks } from "./fitting-blocks.ts";
import { BLOCKS_TYPE, readBlocks, writeBlocks } from "./copied-blocks.ts";
import { applyAttrsChange, customBlockRenderers, pasteCustomBlock, reportThrown } from "./custom-blocks.ts";
import { offsetInBlock, sameSelection, isCaret, SelectionMapping, textFromDOM, type DOMPosition } from "./selection.ts";
import { WaitingPastes, type PastedContent } from "./waiting-pastes.ts";
import type { AuthorNames } from "./author-names.ts";
import { describeAgain, suggestionMarkRenderers } from "./review-marks.ts";
import { installStyles } from "./style.ts";
import { cellsBetween, cellToward, gapBeside, gridOf, layoutOf, textEnds, type Direction } from "./table.ts";
import { diffText, type TextChange } from "./text-change.ts";

export type InputMode = "editcontext" | "contenteditable";

/** A command asked for by input (a key, typing, a paste, a drop, a click on a task box) that the controller refused. */
export interface RefusedEdit {
  readonly command: string;
  /** The controller's own error. Its wording is for code and agents, not for the person typing. */
  readonly error: MolatError;
}
/**
 * What a paste lost. "formatting": it is too large or can't be read, so only its plain text went in.
 * "too large": none of it went in. "refused": it can't go in where the caret or selection is.
 * "formatting not loaded": what reads it couldn't be loaded (see `loadPasteReader`), so only its plain text went in.
 * "not loaded": the same, and it had no plain text, so none of it went in.
 */
export type PasteLoss = "formatting" | "too large" | "refused" | "formatting not loaded" | "not loaded";

export interface ViewOptions {
  /** Tells text, container and atom blocks apart. Without it the view guesses from each block's shape. */
  readonly schema?: SchemaSpec;
  /**
   * Custom blocks (from `defineBlock`): those with an `element` render as that custom element, which
   * may change its attrs with ATTRS_CHANGE_EVENT; a pasted line one of them recognizes becomes that block.
   */
  readonly customBlocks?: readonly BlockDefinition[];
  /** Renderers by type; they replace the defaults (and custom blocks' elements) for the same type. */
  readonly blocks?: Readonly<Record<string, BlockRenderer>>;
  readonly marks?: Readonly<Record<string, MarkRenderer>>;
  readonly atoms?: Readonly<Record<string, AtomRenderer>>;
  /**
   * Who local edits are attributed to. Default: the controller's actor. Leave it unset, or pass the
   * same actor: undo and the menus in @molat/elements act as `controller.actor`, so typing done as
   * anyone else isn't treated as this person's.
   */
  readonly actor?: Actor;
  /** "auto" (default) uses EditContext where the browser has it, else contenteditable + beforeinput. */
  readonly input?: "auto" | InputMode;
  /** Extra key bindings; they replace default bindings for the same key. */
  readonly keymap?: Keymap;
  /** Default: `markdownInputRules`. Pass `[]` to turn input rules off. */
  readonly inputRules?: readonly InputRule[];
  /**
   * Turns pasted HTML into blocks, which the `insertContent` command then puts at the caret. Return
   * `null` (or throw) when the HTML can't be read, and the plain text is pasted instead. Without it,
   * only plain text is pasted. @molat/elements sets it to read HTML with @molat/format.
   */
  readonly readPastedHtml?: (html: string) => readonly Block[] | null;
  /** Names the authors of suggestions in their descriptions; `EditorView.setAuthorNames` changes it later. Default: their ids. */
  readonly authorNames?: AuthorNames;
  /**
   * Turns pasted plain text into blocks, for text that stands for more than lines, such as a
   * tab-separated table. Return `null` to paste it line by line, which also happens when the blocks
   * don't fit at the caret. Throw when it is too large to read: it is pasted line by line, and
   * `onPasteLoss` is told. @molat/elements sets it to read tables with @molat/format.
   */
  readonly readPastedText?: (text: string) => readonly Block[] | null;
  /**
   * For readers whose code loads later: called before pasted HTML is read ("html"), and before plain text with a tab is
   * ("text"). Return null when the reader is there, and the paste goes in at once. Return a promise to have the paste
   * wait: it goes in at the place it was made. If the promise rejects, the plain text does, and `onPasteLoss` is told.
   */
  readonly loadPasteReader?: (kind: "html" | "text") => Promise<unknown> | null;
  /**
   * Called when a paste doesn't go in as it was copied, with what happened to it (see `PasteLoss`).
   * Tell the person. @molat/elements shows a notice.
   */
  readonly onPasteLoss?: (loss: PasteLoss) => void;
  /** Starts the view read-only; `EditorView.setReadOnly` changes it later. Default: false. */
  readonly readOnly?: boolean;
  /**
   * Called each time an edit from input is refused, also when nothing needs saying (Backspace at the start of the
   * document). Not called while read-only, nor when the key or paste goes on to do something else, as Tab does.
   */
  readonly onEditRefused?: (refused: RefusedEdit) => void;
}

/** A document rendered into an element and kept editable through an EditorController. */
export interface EditorView {
  readonly dom: HTMLElement;
  readonly inputMode: InputMode;
  /** The point for a DOM boundary point, or null outside the view. */
  pointFromDOM(node: Node, offset: number): Point | null;
  /**
   * The DOM boundary point for a point, or null when its block isn't a text block. A block of a
   * large document that isn't drawn yet is drawn first.
   */
  domFromPoint(point: Point): DOMPosition | null;
  /** The Molat selection the DOM selection stands for. */
  selectionFromDOM(): Selection | null;
  /**
   * Brings the controller's selection in line with the DOM selection now. `selectionchange` arrives
   * late, so a key handler outside the view calls this before it acts on the caret.
   */
  readDOMSelection(): void;
  /** Viewport rectangle of a selection or a block (drawing it first if it isn't yet; the title's when a closed toggle hides it), or null when it isn't rendered. */
  rectOf(target: Selection | BlockId): Rect | null;
  /**
   * Where `query` occurs in the text shown here, in document order, also in blocks of a large document that aren't
   * drawn yet (the browser's own find misses those). Content this editor can't display is left out. See `findText` in @molat/engine.
   */
  findText(query: string, options?: { readonly matchCase?: boolean; readonly wholeWord?: boolean }): readonly TextRange[];
  /**
   * Marks found text, and `current`, one of `matches`, in a stronger colour, in place of what was marked before; `[]`
   * marks nothing. Blocks drawn later get their marks then. In a block that changes, `findInBlock` finds them again;
   * without it, the block loses its marks until this is called again. A block with thousands of matches shows the first 1,000 and `current`.
   */
  showFoundText(matches: readonly TextRange[], current?: TextRange, findInBlock?: (block: Block) => readonly TextRange[]): void;
  /** Scrolls text into sight, drawing its block first if it isn't yet. Text under `cover`, such as a bar over the document, isn't in sight. */
  scrollToText(range: TextRange, cover?: Element): void;
  /**
   * The DOM range a selection covers, without drawing anything: an end in a block of a large document that isn't drawn
   * yet is put where its placeholder is. Null when nothing drawn is in it, and for a caret in a block that isn't drawn.
   * Someone else's selection is measured with it, so that following them doesn't draw the document where they are.
   */
  drawnRangeOf(selection: Selection): Range | null;
  focus(): void;
  /** Reports a refused command that a control ran, such as the toolbar's Undo, to `onEditRefused`, as after its key. */
  tellRefused(refused: RefusedEdit): void;
  /** Whether what people do in the text (typing, paste, cut, drop, undo, shortcuts) leaves the document as it is. */
  readonly isReadOnly: boolean;
  /**
   * Makes the text read-only, or editable again, keeping the selection and the focus. Text can still be selected
   * and copied, links open with a click, and changes from the controller (remote edits, the app's own commands) still show.
   * Text an input method is composing is committed first.
   */
  setReadOnly(isReadOnly: boolean): void;
  /** Finds the names suggestions' authors are shown by; null when only their ids are. */
  readonly authorNames: AuthorNames | null;
  /** Changes `authorNames` and writes the names shown again. Call it with the same function when it knows more names. */
  setAuthorNames(names: AuthorNames | null): void;
  destroy(): void;
}

/** Renders `controller.doc` into `element` and turns input in it into controller commands. */
export function mountView(element: HTMLElement, controller: EditorController, options: ViewOptions = {}): EditorView {
  const view = new View(element, controller, options);
  mountedViews.set(element, view);
  return view;
}

/** Shared by every copy of this package on the page. A change to what `takesPaste` asks of a view needs a new key. */
const mountedViews = ((globalThis as Record<symbol, unknown>)[Symbol.for("@molat/view/mounted-views/1")] ??= new WeakMap()) as WeakMap<EventTarget, Pick<View, "takesPaste">>;

/**
 * Whether the view that is `surface`, or is inside it, takes a paste in it as an edit of its own text. Not while an
 * input method composes or the view is read-only, nor from a control inside a custom block, which takes the paste itself.
 * For UI around the view that handles some pastes before it does.
 */
export function takesPaste(surface: Element, event: Event): boolean {
  let view: Pick<View, "takesPaste"> | undefined;
  // The outermost view, when a custom block has an editor of its own in it: that one is a control to this one.
  for (const target of event.composedPath()) {
    view = mountedViews.get(target) ?? view;
    if (target === surface) return view?.takesPaste(event) ?? false;
  }
  return false;
}

/**
 * A document with more top-level blocks than this is drawn in parts: the first render draws the
 * blocks that fill about two viewports from the top, the last few and those at the selection's ends;
 * placeholders hold the place of the rest, which are drawn as they come near the viewport or when
 * something needs their DOM. (Drawing the rest when idle would lay the whole document out again for
 * every batch: on 100,000 blocks that took over 30 s of main-thread work.)
 */
const DEFERRED_RENDER_THRESHOLD = 1000;
/** The last top-level blocks are always drawn, so moving to the end of the document lands in real text. */
const LAST_BLOCKS_DRAWN = 3;
/** Top-level blocks drawn on each side of the selection's ends, so arrow keys and neighbours meet real text. */
const BLOCKS_DRAWN_AROUND_SELECTION = 2;
/** Placeholders this close to the viewport (a viewport above and below) are drawn. */
const NEAR_VIEWPORT_MARGIN = "100% 0px";
/** Assumed size of 1em, in CSS pixels, when sizing the first render against the viewport. */
const ASSUMED_EM_PX = 16;

/** The only command keys run in a read-only view: it moves the selection and nothing else. */
const READING_COMMAND = "selectAll";

const ARROWS: Readonly<Record<string, Direction>> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };

/** Keys that take the caret out of a selection, and the end of it they go to. */
const LEAVING_KEYS: Readonly<Record<string, "start" | "end">> = {
  ArrowLeft: "start", ArrowUp: "start", Home: "start", PageUp: "start",
  ArrowRight: "end", ArrowDown: "end", End: "end", PageDown: "end",
};

/** Input types whose effect we can't express as one command: delete the browser's target range instead. */
const RANGE_DELETES = new Set([
  "deleteWordBackward",
  "deleteWordForward",
  "deleteSoftLineBackward",
  "deleteSoftLineForward",
  "deleteHardLineBackward",
  "deleteHardLineForward",
  "deleteEntireSoftLine",
  "deleteContent",
  "deleteByCut",
]);

const FORMAT_MARKS: Readonly<Record<string, string>> = {
  formatBold: "bold",
  formatItalic: "italic",
  formatUnderline: "underline",
  formatStrikeThrough: "strike",
  formatSuperscript: "superscript",
  formatSubscript: "subscript",
};

/** What the EditContext input path needs from the view. Not public API. */
export interface InputHost {
  readonly root: HTMLElement;
  readonly controller: EditorController;
  readonly tree: BlockTree;
  readonly mapping: SelectionMapping;
  /** Runs a command; also checks input rules after typed text. */
  run(command: string, args?: Readonly<Record<string, unknown>>): boolean;
  insertTyped(text: string): void;
  /** Runs Enter's or Shift+Enter's command, then the input rules for the line it ended. */
  breakLine(command: "splitBlock" | "insertHardBreak"): void;
  setSelection(selection: Selection): void;
  /**
   * Deletes the selected text, which is what the browser found beside the caret for a word or line delete
   * (`inputType`). Text struck already is passed over: the word or line past it goes instead.
   */
  deleteBesideCaret(inputType: string): void;
  /** Replaces `from..to` of a text block with `text` as one edit. */
  replaceInBlock(blockId: BlockId, change: TextChange): void;
  /** Re-renders the document, rebuilding `force` blocks and showing `preview` in one block. */
  render(force?: ReadonlySet<BlockId>, preview?: { blockId: BlockId; composition: CompositionPreview }): void;
  /** Puts the DOM selection where the model's is; `isExact` as in `SelectionMapping.setDOMSelection`. */
  syncDOMSelection(isExact?: boolean): void;
  /** Scrolls to the caret when it is out of sight. Only for what this person typed or did with a key. */
  showCaret(): void;
  readDOMSelection(): void;
  handleShortcut(event: KeyboardEvent): boolean;
  hasFocus(): boolean;
  /** Set while an input method composes; the view then leaves the DOM and the model alone. */
  isComposing: boolean;
  /**
   * Gets ready for a composition: deletes a text range or a block selection (as typing would), so
   * the IME composes at a caret in one text block. Returns that block, or null if there is no caret.
   */
  prepareComposition(): BlockId | null;
  /**
   * Starts a composition in `blockId` (null: no caret): from now on the view leaves the DOM alone and
   * records incoming transactions.
   */
  beginComposition(blockId: BlockId | null): void;
  /** Ends a composition whose text isn't in a known block: rebuilds the DOM from the model and inserts `text` at the caret. */
  endCompositionWithoutCaret(text: string): void;
  /**
   * Ends a composition: catches up with the model, commits `change` (made against the block as it
   * was when composition started) as one edit at the place it maps to now, and rebuilds the block.
   */
  commitComposed(blockId: BlockId, change: TextChange | null): void;
  /** Where a range of the block as it was at compositionstart is now, after the transactions recorded since. */
  mapDuringComposition(range: CompositionRange): CompositionRange | null;
  /** Viewport box of the current selection, for placing IME windows. */
  rectOfSelection(): DOMRect | null;
}

class View implements EditorView, InputHost, TaskBoxHost, ToggleHost, ContentsHost {
  readonly dom: HTMLElement;
  readonly root: HTMLElement;
  readonly controller: EditorController;
  readonly tree: BlockTree;
  readonly mapping: SelectionMapping;
  readonly inputMode: InputMode;
  isComposing = false;

  readonly #actor: Actor;
  readonly #keymap: Map<string, KeyBinding>;
  /** Keys the app bound itself: they win over table navigation. */
  readonly #ownKeys: ReadonlySet<string>;
  readonly #inputRules: readonly InputRule[];
  readonly #schema: SchemaSpec | undefined;
  readonly #customBlocks: readonly BlockDefinition[];
  /** Set from a mouse press until the browser has moved the focus and the caret for it. */
  #pressTimer: ReturnType<typeof setTimeout> | undefined;
  /** Whether what is selected is what a triple click left, which is whole lines: until a key, an edit or the page selects something else. */
  #hasPressedLines = false;
  /** The block of text the last press was in, when it was the second or third of a double or triple click. */
  #pressedAgain: BlockId | null = null;
  /** Set from a key that leaves a selection of blocks until the selection is next read: puts the caret where the browser didn't. */
  #finishLeaving: (() => void) | null = null;
  readonly #readPastedHtml: ((html: string) => readonly Block[] | null) | undefined;
  readonly #readPastedText: ((text: string) => readonly Block[] | null) | undefined;
  readonly #loadPasteReader: ViewOptions["loadPasteReader"];
  readonly #waitingPastes = new WaitingPastes();
  readonly #onEditRefused: ((refused: RefusedEdit) => void) | undefined;
  readonly #onPasteLoss: ((loss: PasteLoss) => void) | undefined;
  /** Custom block types rendered as their own elements. */
  readonly #contents: ContentsLists;
  readonly #customTypes: ReadonlySet<string>;
  /** Matches blocks an app draws itself, whose attrs their element doesn't show: a copy adds them. */
  readonly #ownDrawnBlocks: string;
  readonly #isApple: boolean;
  readonly #codeColors: CodeColors;
  readonly #cleanup: (() => void)[] = [];
  /** Undefined in contenteditable mode, and while read-only. */
  #editContext: EditContextInput | undefined;
  #isReadOnly = false;
  readonly #openToggles = new OpenToggles();
  #authorNames: AuthorNames | null;
  /** Whether the view made the element focusable (it had no tabindex of its own). */
  #hasOwnTabStop = false;
  /** contenteditable: the block an IME composed in, committed from the DOM once composition ends. */
  #compositionBlock: BlockId | null = null;
  #commitTimer: ReturnType<typeof setTimeout> | undefined;
  /** What compositionend said was composed, to fall back on when the IME wrote outside the block. */
  #composedData = "";
  /** The block a composition is in, and its text-block neighbours as last rendered. */
  #composingIn: BlockId | null = null;
  /** Chromium started the composition over without ending it; see #onCompositionStart. */
  #compositionRestarted = false;
  #composingNeighbours: { before?: BlockId; after?: BlockId } = {};
  /** Transactions applied while an IME composed (remote, agent): the composed text is mapped through them. */
  #transactionsDuringComposition: Transaction[] = [];
  /** Blocks the browser changed after a beforeinput it wouldn't let us cancel; rebuilt from the model on `input`. */
  #blocksToRestore: Set<BlockId> | null = null;
  #selectedBlockEls: HTMLElement[] = [];
  /** An arrow, Home, End or a page key was pressed, and what it does to the browser's selection isn't read yet. */
  #isKeyMovingCaret = false;
  /** What is being typed or pressed selected everything: the page stays where it is, as in any text. */
  #isSelectingAll = false;
  /** The text being dragged from here, kept in place through others' edits, and the value the drag carries as `DRAG_TYPE`. */
  #dragged: { readonly selection: Selection; readonly key: string } | null = null;
  /** Draws placeholders as they come near the viewport, while some blocks are not drawn yet. */
  #nearViewport: IntersectionObserver | undefined;
  readonly #foundText: FoundText;
  /** Where copy and cut across placeholders draw what is behind them: a document with no window. */
  #clipboardDocument: Document | undefined;

  constructor(element: HTMLElement, controller: EditorController, options: ViewOptions) {
    this.dom = this.root = element;
    this.controller = controller;
    this.#actor = options.actor ?? controller.actor;
    const win = element.ownerDocument.defaultView;
    this.#isApple = isApplePlatform(win?.navigator);
    this.#keymap = compileKeymap({ ...defaultKeymap, ...options.keymap }, this.#isApple);
    this.#ownKeys = new Set(Object.keys(options.keymap ?? {}).map((key) => normalizeKeyName(key, this.#isApple)));
    this.#inputRules = options.inputRules ?? markdownInputRules;
    this.#schema = options.schema;
    this.#customBlocks = options.customBlocks ?? [];
    this.#readPastedHtml = options.readPastedHtml;
    this.#readPastedText = options.readPastedText;
    this.#loadPasteReader = options.loadPasteReader;
    this.#onEditRefused = options.onEditRefused;
    this.#onPasteLoss = options.onPasteLoss;
    this.#customTypes = new Set(this.#customBlocks.filter((block) => block.element !== undefined).map((block) => block.type));
    const plainTypes = Object.keys(defaultBlockRenderers).filter((type) => !Object.hasOwn(options.blocks ?? {}, type));
    this.#ownDrawnBlocks = `[data-type]:not(${plainTypes.map((type) => `[data-type="${type}"]`).join(", ")})`;
    this.#isReadOnly = options.readOnly ?? false;
    this.#authorNames = options.authorNames ?? null;
    const namesNow: AuthorNames = (author) => this.#authorNames?.(author);
    installStyles(element.ownerDocument);
    this.tree = new BlockTree(
      element,
      {
        blocks: { ...defaultBlockRenderers, task_item: taskItemRenderer(this), toggle: toggleRenderer(this), ...customBlockRenderers(this.#customBlocks), ...options.blocks },
        marks: { ...defaultMarkRenderers, ...suggestionMarkRenderers(namesNow), ...options.marks },
        atoms: { ...defaultAtomRenderers, ...options.atoms },
        authorNames: namesNow,
      },
      options.schema,
    );
    this.#codeColors = new CodeColors(win, this.tree);
    this.mapping = new SelectionMapping(element, this.tree, (selection) => this.#withoutNextLine(this.#openToggles.asSelected(this.controller.doc, selection)));
    this.#contents = new ContentsLists(element, this);
    this.#foundText = new FoundText(element.ownerDocument, this.tree);

    element.classList.add("molat-view");
    element.setAttribute("role", "textbox");
    element.setAttribute("aria-multiline", "true");
    element.translate = false;
    element.replaceChildren();

    const wantsEditContext = options.input === "editcontext" || (options.input !== "contenteditable" && hasEditContext(win));
    this.inputMode = wantsEditContext && hasEditContext(win) ? "editcontext" : "contenteditable";
    this.#deferOffscreenBlocks(win);
    this.render();

    this.#listenForInput("keydown", (e) => this.#onKeyDown(e as KeyboardEvent));
    this.#listenForInput("paste", (e) => this.#onPaste(e as ClipboardEvent));
    this.#listenForInput("cut", (e) => this.#withLineBreak(() => this.#onCut(e as ClipboardEvent)));
    this.#listen(element, "copy", (e) => this.#withLineBreak(() => this.#onCopy(e as ClipboardEvent)));
    // Chrome can send these to the page instead when the selected block has no text, such as a video.
    const { body } = element.ownerDocument;
    this.#listen(element.ownerDocument, "cut", (e) => e.target === body && this.#hasBlocksInFocus() && this.#onCut(e as ClipboardEvent));
    this.#listen(element.ownerDocument, "copy", (e) => e.target === body && this.#hasBlocksInFocus() && this.#onCopy(e as ClipboardEvent));
    this.#listen(element, "dragstart", (e) => this.#withLineBreak(() => this.#onDragStart(e as DragEvent)));
    this.#listen(element, "dragend", () => (this.#dragged = null));
    this.#listen(element, "drop", (e) => this.#onDrop(e as DragEvent));
    this.#listen(element, "mousedown", (e) => this.#onMouseDown(e as MouseEvent));
    this.#listen(element, "click", (e) => {
      if (!this.#isReadOnly && isSelectingFile(e.target)) e.preventDefault();
    });
    this.#listen(element, "focus", () => this.#onFocus());
    const customTypes = this.#customTypes;
    if (customTypes.size > 0) {
      // Capture phase: an element's event reaches the view whether or not it bubbles.
      this.#listen(
        element,
        ATTRS_CHANGE_EVENT,
        (e) => {
          if (!this.#isReadOnly && e.target instanceof Element && element.contains(e.target)) applyAttrsChange(this.controller, this.#actor, e.target, customTypes, e);
        },
        { capture: true },
      );
    }
    this.#listen(element.ownerDocument, "selectionchange", () => this.#onSelectionChange());
    this.#cleanup.push(() => this.#editContext?.detach());
    this.#applyReadOnly();
    if (this.inputMode === "contenteditable") {
      this.#listenForInput("beforeinput", (e) => this.#onBeforeInput(e as InputEvent));
      this.#listen(element, "input", (e) => this.#onInput(e as InputEvent));
      this.#listen(element, "compositionstart", (e) => {
        if (!this.#isFromCustomElement(e)) this.#onCompositionStart();
      });
      this.#listen(element, "compositionend", (e) => {
        if (!this.#isFromCustomElement(e)) this.#onCompositionEnd(e as CompositionEvent);
      });
    }
    const unsubscribe = controller.subscribe((change) => this.#onChange(change));
    this.#cleanup.push(unsubscribe);
  }

  /** Listens for something the person does to edit: what they changed with it, and the caret, is then in sight. */
  #listenForInput(type: string, handler: (e: Event) => void): void {
    this.#listen(this.root, type, (event) => {
      const { doc, selection } = this.controller;
      this.#isSelectingAll = false;
      handler(event);
      if (this.#isSelectingAll) return;
      const isSelectedAsBefore = sameSelection(this.controller.selection, selection);
      if (this.controller.doc === doc && isSelectedAsBefore) return;
      // Formatting what is selected: the person is looking at some of it, not at where it ends.
      if (isSelectedAsBefore && !isCaret(selection) && this.#isSelectionInSight()) return;
      this.showCaret();
    });
  }

  #listen(target: EventTarget, type: string, handler: (e: Event) => void, options?: { capture: boolean }): void {
    target.addEventListener(type, handler, options);
    this.#cleanup.push(() => target.removeEventListener(type, handler, options));
  }

  destroy(): void {
    if (mountedViews.get(this.root) === this) mountedViews.delete(this.root);
    clearTimeout(this.#commitTimer);
    this.#waitingPastes.clear();
    this.showFoundText([]);
    clearTimeout(this.#pressTimer);
    this.#stopDrawingDeferred();
    for (const fn of this.#cleanup.splice(0)) fn();
    this.#codeColors.destroy();
    this.root.removeAttribute("contenteditable");
    this.root.removeAttribute("role");
    this.root.removeAttribute("aria-multiline");
    this.root.removeAttribute("aria-readonly");
    if (this.#hasOwnTabStop) this.root.removeAttribute("tabindex");
    this.root.classList.remove("molat-view");
  }

  // ---- Read-only --------------------------------------------------------------------------

  get isReadOnly(): boolean {
    return this.#isReadOnly;
  }

  get authorNames(): AuthorNames | null {
    return this.#authorNames;
  }

  setAuthorNames(names: AuthorNames | null): void {
    this.#authorNames = names;
    describeAgain(this.root);
  }

  setReadOnly(isReadOnly: boolean): void {
    if (isReadOnly === this.#isReadOnly) return;
    this.#finishComposition();
    // selectionchange can still be on its way.
    if (this.hasFocus()) this.readDOMSelection();
    this.#isReadOnly = isReadOnly;
    if (isReadOnly) this.#waitingPastes.clear();
    this.#applyReadOnly();
    setTaskBoxesDisabled(this.root, isReadOnly);
    setToggleButtonsReadOnly(this.root, isReadOnly);
    this.#contents.update(this.controller.doc.blocks);
    this.syncDOMSelection();
  }

  /**
   * Read-only, the element is an ordinary one that can be focused, not a place to type: links open with a click,
   * nothing can be dropped in it, and no on-screen keyboard or input method starts.
   */
  #applyReadOnly(): void {
    const { root } = this;
    // Before the element stops being editable, so that it keeps the focus.
    if (!root.hasAttribute("tabindex") && (this.#isReadOnly || this.inputMode === "editcontext")) {
      root.tabIndex = 0;
      this.#hasOwnTabStop = true;
    }
    if (this.#isReadOnly) root.setAttribute("aria-readonly", "true");
    else root.removeAttribute("aria-readonly");
    if (this.inputMode === "contenteditable") {
      if (this.#isReadOnly) root.removeAttribute("contenteditable");
      else root.contentEditable = "true";
    } else if (this.#isReadOnly) {
      this.#editContext?.detach();
      this.#editContext = undefined;
    } else {
      this.#editContext = attachEditContext(this);
    }
  }

  /** Commits what an input method has composed so far, as ending the composition would. */
  #finishComposition(): void {
    if (this.#editContext) this.#editContext.finishComposition();
    else if (this.#compositionBlock) {
      this.isComposing = false;
      this.#commitComposition();
    } else if (this.isComposing) this.endCompositionWithoutCaret("");
  }

  // ---- Rendering --------------------------------------------------------------------------

  render(force?: ReadonlySet<BlockId>, preview?: { blockId: BlockId; composition: CompositionPreview }): void {
    if (this.tree.hasDeferred) this.#materializeSelection();
    const focusedLine = this.#contents.focusedLine();
    this.tree.update(this.controller.doc.blocks, force, preview);
    this.#contents.update(this.controller.doc.blocks, focusedLine);
    this.#foundText.refresh(this.tree.lastRendered, preview?.blockId);
    this.#markSelectedBlocks();
    if (!this.tree.hasDeferred) this.#stopDrawingDeferred();
    this.#codeColors.refresh(this.tree.lastRendered);
  }

  /**
   * On a large document, leaves the top-level blocks past about two viewports (but not the last
   * few) undrawn, behind placeholders. Those that come near the viewport are drawn by #nearViewport;
   * without IntersectionObserver, everything is drawn.
   */
  #deferOffscreenBlocks(win: Window | null): void {
    const blocks = this.controller.doc.blocks;
    const Observer = (win as (Window & { IntersectionObserver?: typeof IntersectionObserver }) | null)?.IntersectionObserver;
    if (blocks.length <= DEFERRED_RENDER_THRESHOLD || typeof Observer !== "function") return;
    const budget = ((win?.innerHeight || 800) * 2) / ASSUMED_EM_PX;
    let shown = 0;
    for (let used = 0; shown < blocks.length && used < budget; shown++) used += estimatedHeight(blocks[shown]!);
    const deferred = blocks.slice(shown, Math.max(shown, blocks.length - LAST_BLOCKS_DRAWN));
    if (deferred.length === 0) return;
    const observer: IntersectionObserver = new Observer(
      (entries) => {
        // disconnect() doesn't drop entries already queued: after destroy (or once all is drawn) they are stale.
        if (this.#nearViewport !== observer) return;
        const near = entries.filter((entry) => entry.isIntersecting).map((entry) => entry.target);
        this.#drawDeferred(() => near.reduce((changed, el) => this.tree.materializePlaceholder(el) || changed, false));
      },
      { rootMargin: NEAR_VIEWPORT_MARGIN },
    );
    this.#nearViewport = observer;
    this.tree.placeholderWatcher = observer;
    this.tree.defer(deferred.map((block) => block.id));
  }

  /**
   * Marks blocks to draw with `materialize` and draws them, unless an input method is composing (the
   * DOM is its own then): they are drawn by the render that ends the composition.
   */
  #drawDeferred(materialize: () => boolean): void {
    if (materialize() && !this.isComposing && !this.#compositionBlock) this.render();
  }

  #stopDrawingDeferred(): void {
    this.#nearViewport?.disconnect();
    this.#nearViewport = undefined;
    this.tree.placeholderWatcher = undefined;
  }

  /**
   * Marks the top-level blocks at the selection's ends, and a few around each, to be drawn: mapping
   * the selection and input need their DOM. The blocks between stay as they are: a DOM range runs
   * across placeholders, and copy and cut read what is behind them from the document.
   */
  #materializeSelection(): void {
    const sel = this.controller.selection;
    const ends = sel.kind === "text" ? [sel.anchor.blockId, sel.head.blockId] : [sel.blockIds[0], sel.blockIds[sel.blockIds.length - 1]];
    for (const id of ends) if (id !== undefined) this.tree.materializeBetween(this.controller.doc.blocks, id, id, BLOCKS_DRAWN_AROUND_SELECTION);
  }

  /** Draws a block, or the ends of a selection (all of a block selection), now if not drawn yet (not while an input method composes). */
  #materializeNow(target: Selection | BlockId): void {
    if (!this.tree.hasDeferred) return;
    const blocks = this.controller.doc.blocks;
    this.#drawDeferred(() => {
      if (typeof target === "string") return this.tree.materialize(blocks, [target]);
      if (target.kind === "text") return this.tree.materialize(blocks, [target.anchor.blockId, target.head.blockId]);
      const first = target.blockIds[0];
      return first !== undefined && this.tree.materializeBetween(blocks, first, target.blockIds[target.blockIds.length - 1]!, 0);
    });
  }

  #onChange(change: EditorChange): void {
    // Reading what the browser selected leaves the two the same.
    if (this.#hasPressedLines && (!change.docChanged || this.#isOwn(change))) {
      const read = this.mapping.selectionFromDOM();
      this.#hasPressedLines = read !== null && sameSelection(read, this.controller.selection);
    }
    for (const op of change.transaction.ops) {
      const selection = this.#dragged && mapSelection(this.#dragged.selection, { op });
      this.#dragged = this.#dragged && selection && { ...this.#dragged, selection };
    }
    this.#waitingPastes.follow(change, this.#isOwn(change));
    // While an IME composes, and until its text is committed, the DOM is the IME's; the commit catches up with the model.
    if (this.isComposing || this.#compositionBlock) {
      this.#transactionsDuringComposition.push(change.transaction);
      this.#noteComposingNeighbours();
      // EditContext draws the composition itself, so it can show others' edits right away.
      if (this.isComposing) this.#editContext?.refreshComposition();
      return;
    }
    this.#keepUnreadSelection(change);
    if (this.#isOwn(change)) this.#openToggles.openInserted(change.transaction.ops);
    this.render();
    // The caret never is where nothing shows: going there opens the toggle (typing in it, undo, a search result).
    for (const id of this.#openToggles.openAround(this.controller.doc, this.controller.selection)) this.#showToggle(id);
    // An edit that removes the caret's block leaves the browser's caret between blocks. That reads as the right place,
    // but beside an image Chromium soon moves it to the start of the document.
    this.syncDOMSelection(change.docChanged);
    this.#editContext?.sync();
  }

  /**
   * Someone else's edit can arrive after the browser moved the caret and before its selectionchange. Rendering would
   * put the caret back where the model has it, so the model takes the move first, carried through the edit. Called
   * before rendering: the DOM still shows the document as it was when the caret moved.
   */
  #keepUnreadSelection(change: EditorChange): void {
    // This person's own edits start from the selection they read, and say where it ends up.
    if (!change.docChanged || this.#isOwn(change) || !this.hasFocus() || !this.mapping.hasUnreadDOMSelection()) return;
    let moved = this.mapping.selectionFromDOM();
    for (const op of change.transaction.ops) moved = moved && mapSelection(moved, { op });
    // Refused when the edit removed the block it was in; the model's own selection then stands.
    if (moved && !sameSelection(moved, this.controller.selection)) this.setSelection(moved);
  }

  #isOwn(change: EditorChange): boolean {
    return !change.isRemote && change.actor.kind === this.#actor.kind && change.actor.id === this.#actor.id;
  }

  #markSelectedBlocks(): void {
    for (const el of this.#selectedBlockEls) el.classList.remove("molat-selected");
    this.#selectedBlockEls = [];
    const sel = this.controller.selection;
    const isCells = sel.kind === "blocks" && sel.blockIds.every((id) => isTableCellType(this.tree.get(id)?.block.type ?? ""));
    this.root.classList.toggle("molat-cells-selected", isCells);
    this.root.classList.toggle("molat-blocks-selected", sel.kind === "blocks");
    if (sel.kind === "text") {
      const [anchor, head] = [this.tree.get(sel.anchor.blockId)?.dom, this.tree.get(sel.head.blockId)?.dom];
      if (!anchor || !head || anchor === head) return;
      // What they hide can't look selected, and goes with a delete: the whole toggle is marked.
      this.#selectedBlockEls = closedTogglesBetween(this.root, anchor, head);
      for (const el of this.#selectedBlockEls) el.classList.add("molat-selected");
      return;
    }
    for (const id of sel.blockIds) {
      const entry = this.tree.get(id);
      if (!entry) continue;
      entry.dom.classList.add("molat-selected");
      this.#selectedBlockEls.push(entry.dom);
    }
  }

  /** Puts the caret at a heading's start and scrolls it to the top. */
  goToHeading(id: BlockId): void {
    if (!findBlock(this.controller.doc, id)) return;
    const point = { blockId: id, offset: 0 };
    this.root.focus({ preventScroll: true });
    this.setSelection({ kind: "text", anchor: point, head: point });
    this.#materializeNow(id);
    this.syncDOMSelection();
    this.tree.get(id)?.dom.scrollIntoView?.({ block: "start" });
  }

  // ---- Selection --------------------------------------------------------------------------

  hasFocus(): boolean {
    const active = this.root.ownerDocument.activeElement;
    return !!active && (active === this.root || this.root.contains(active));
  }

  syncDOMSelection(isExact = false): void {
    if (this.isComposing || !this.hasFocus()) return;
    this.mapping.setDOMSelection(this.controller.selection, isExact);
  }

  /** Brings the model selection in line with the DOM selection (selectionchange fires late, so handlers call this first). */
  readDOMSelection(): void {
    if (this.isComposing) return;
    this.#finishLeaving?.();
    const sel = this.mapping.selectionFromDOM();
    if (!sel) return;
    this.mapping.markDOMSelectionRead();
    if (!sameSelection(sel, this.controller.selection)) this.setSelection(sel);
  }

  /**
   * After a triple click, `selection` without the line below: the browser selects to its start, so typing would join it
   * on, and a heading or list would take it along. Not where something without text is between the two.
   */
  #withoutNextLine(selection: Selection & { kind: "text" }): Selection & { kind: "text" } {
    const { anchor, head } = selection;
    if (!this.#hasPressedLines || head.offset !== 0 || head.blockId === anchor.blockId) return selection;
    const { doc } = this.controller;
    const last = blockBeside(doc, head.blockId, false);
    if (!last?.content || this.#openToggles.hiding(doc, last.id) || !isBefore(this.tree.get(anchor.blockId)?.dom, this.tree.get(head.blockId)?.dom)) return selection;
    return { ...selection, head: { blockId: last.id, offset: blockText(last).length } };
  }

  /** Runs `take`, a copy, cut or drag, on all the browser selected: after a triple click, with the break after the line. */
  #withLineBreak(take: () => void): void {
    const { doc } = this.controller;
    const hadPressedLines = this.#hasPressedLines;
    this.#hasPressedLines = false;
    take();
    if (!hadPressedLines || this.controller.doc !== doc) return;
    this.#hasPressedLines = true;
    this.readDOMSelection();
  }

  setSelection(selection: Selection): void {
    this.controller.apply({ ops: [], actor: this.#actor, selectionAfter: selection, addToHistory: false });
  }

  #onSelectionChange(): void {
    if (this.isComposing || this.#compositionBlock) return;
    const isMovedByKey = this.#isKeyMovingCaret;
    this.#isKeyMovingCaret = false;
    const sel = this.root.ownerDocument.getSelection();
    if (!sel?.anchorNode || !this.root.contains(sel.anchorNode)) return;
    // Focus is on a control elsewhere (a menu's button): the text isn't being edited, and a browser
    // moving its hidden selection while the text re-renders is not the person selecting.
    const active = this.root.ownerDocument.activeElement;
    if (active && active !== this.root.ownerDocument.body && !this.hasFocus()) return;
    const { selection } = this.controller;
    this.readDOMSelection();
    if (isMovedByKey && !sameSelection(this.controller.selection, selection)) this.showCaret();
  }

  #isSelectionInSight(): boolean {
    const box = this.rectOfSelection();
    return !!box && isPartlyInSight(this.root, box);
  }

  showCaret(): void {
    if (!this.hasFocus()) return;
    const { selection } = this.controller;
    const inside = this.tree.get(selection.kind === "text" ? selection.head.blockId : (selection.blockIds.at(-1) ?? ""))?.dom;
    if (inside) keepInSight(inside, () => this.#caretBox());
  }

  /** Where the caret is, or the end of the selection that moves; the last of selected blocks. */
  #caretBox(): DOMRect | null {
    const { selection } = this.controller;
    // What is being composed isn't in the document yet; the browser's caret is after it.
    const drawn = this.isComposing ? this.root.ownerDocument.getSelection() : null;
    if (drawn?.focusNode && this.root.contains(drawn.focusNode)) {
      const caret = this.root.ownerDocument.createRange();
      caret.setStart(drawn.focusNode, drawn.focusOffset);
      const box = caret.getBoundingClientRect();
      if (box.height > 0) return box;
    }
    const last = selection.kind === "text" ? { ...selection, anchor: selection.head } : selection.blockIds.at(-1);
    const rect = last === undefined ? null : this.rectOf(last);
    return rect && new DOMRect(rect.x, rect.y, rect.width, rect.height);
  }

  #onFocus(): void {
    // A press gives the focus before it places the caret, and the browser keeps a selection made in between: the
    // person would type over what was selected before, not where they clicked.
    if (this.#pressTimer !== undefined) return;
    // Coming back by a key or a call, Chromium has put a caret at the start of the text, which nobody chose.
    const isBackOnBlocks = this.controller.selection.kind === "blocks" && this.root.ownerDocument.getSelection()?.isCollapsed;
    if (isBackOnBlocks) this.syncDOMSelection();
    else this.#restoreSelection();
  }

  /** Puts the model's selection back in the DOM, unless the DOM selection is in the text already. */
  #restoreSelection(): void {
    const sel = this.root.ownerDocument.getSelection();
    if (!sel?.anchorNode || !this.root.contains(sel.anchorNode)) this.syncDOMSelection();
  }

  /** Settles the selection a press left, once: when the browser is done with the press, or at the key that comes before that. */
  #finishPress(): void {
    if (this.#pressTimer === undefined) return;
    clearTimeout(this.#pressTimer);
    this.#pressTimer = undefined;
    // Not when a control inside a block has the focus: putting the selection back would take it away.
    if ((this.root.getRootNode() as Document | ShadowRoot).activeElement !== this.root) return;
    this.#restoreSelection();
    const pressed = this.#pressedAgain && this.tree.get(this.#pressedAgain);
    const isEnded = pressed ? this.mapping.endSelectionBeforeAtom(pressed) : false;
    if (this.mapping.forgetBlocksAtCaret() || isEnded) this.readDOMSelection();
  }

  #onMouseDown(event: MouseEvent): void {
    clearTimeout(this.#pressTimer);
    this.#pressTimer = undefined;
    this.#pressedAgain = null;
    this.#isKeyMovingCaret = false;
    // The other buttons leave what is selected.
    if (event.button === 0) this.#hasPressedLines = event.detail > 2;
    // The browser moves the focus and the caret before it runs a timer. A press that placed no caret leaves the selection as it was.
    // With Shift held, the press extends the selection that was there, so that one has to be back first.
    if (!event.shiftKey) {
      this.#pressTimer = setTimeout(() => this.#finishPress());
    }
    if (event.button !== 0 || !(event.target instanceof Node)) return;
    if (event.shiftKey) this.#extendFromBlocks(event.target);
    // The path covers a press inside an element's shadow tree, where the target may not be retargeted.
    let block = this.mapping.blockAt(event.target);
    if (!block) for (const step of event.composedPath()) if (step instanceof Node && (block = this.mapping.blockAt(step))) break;
    const gap = event.target instanceof Element ? event.target.closest<HTMLElement>(`[${GAP_ATTR}]`) : null;
    if (gap && this.root.contains(gap)) return this.#pressEmptySlot(event, gap);
    if (event.target === this.root && event.detail === 1 && !event.shiftKey && this.#pressBelow(event)) return;
    if (block?.kind !== "atom") {
      if (block?.kind === "text" && event.detail > 1) this.#pressedAgain = block.block.id;
      // Chromium takes a press at the end of the line above a selected image for one on that selection, and keeps it.
      // Without it, the press places a caret; if it places none, #finishPress puts the selection back.
      const { selection } = this.controller;
      const isOnAtoms = selection.kind === "blocks" && selection.blockIds.every((id) => this.tree.get(id)?.kind === "atom");
      if (isOnAtoms && !event.shiftKey && this.hasFocus()) this.root.ownerDocument.getSelection()?.removeAllRanges();
      return;
    }
    // A line of a table of contents leads somewhere; beside its lines, a click selects the block.
    if (contentsEntryAt(event.target)) return event.preventDefault();
    // A custom block's own controls (buttons, links, inputs) handle their clicks; elsewhere on it, a click selects the block.
    if (this.#customTypes.has(block.block.type) && hasControlBefore(event.composedPath(), block.dom)) return;
    if (this.#isReadOnly && isPlayer(event.target)) return;
    const { block: pressed } = block;
    const select = () => {
      if (!this.hasFocus() || isPlayer(this.root.ownerDocument.activeElement)) this.root.focus({ preventScroll: true });
      this.setSelection({ kind: "blocks", blockIds: [pressed.id] });
      this.syncDOMSelection();
    };
    // A player's own controls need the press (dragging its time or volume), which takes the focus: it comes back once let go.
    if (isPlayer(event.target)) {
      this.root.ownerDocument.addEventListener("mouseup", () => this.tree.get(pressed.id) && this.root.isConnected && select(), { capture: true, once: true });
    } else event.preventDefault();
    // The press has selected the block: nothing is left to do for the caret.
    clearTimeout(this.#pressTimer);
    this.#pressTimer = undefined;
    select();
  }

  /** A press below a table or columns that end the document: a line to write on. The browser would put the caret back inside. */
  #pressBelow(event: MouseEvent): boolean {
    const last = this.controller.doc.blocks.at(-1);
    const box = last && this.tree.get(last.id)?.dom.getBoundingClientRect();
    if (!last || !box || (last.type !== "table" && last.type !== COLUMNS) || event.clientY <= box.bottom) return false;
    if (this.#isReadOnly || this.isComposing || !this.#addLineAfter(last.id)) return false;
    event.preventDefault();
    clearTimeout(this.#pressTimer);
    this.#pressTimer = undefined;
    this.root.focus({ preventScroll: true });
    this.syncDOMSelection();
    return true;
  }

  /** Puts the caret on a new empty line after a block. Not while suggesting, where a line can't be added on its own. Returns whether it did. */
  #addLineAfter(id: BlockId): boolean {
    const { doc } = this.controller;
    const place = findPlace(doc, id);
    if (!place || this.controller.isActive("suggesting")) return false;
    const line: Block = { id: createBlockId((taken) => !!findBlock(doc, taken)), type: this.#schema?.defaultBlock ?? "paragraph", content: [] };
    const point = { blockId: line.id, offset: 0 };
    return this.controller.apply({ ops: [{ type: "insert_block", parentId: place.parentId, index: place.index + 1, block: line }], actor: this.#actor, selectionAfter: { kind: "text", anchor: point, head: point } }).ok;
  }

  /** A press on an empty slot of a table makes its cell and puts the caret there. */
  #pressEmptySlot(event: MouseEvent, gap: HTMLElement): void {
    if (this.#isReadOnly || event.shiftKey) return;
    const row = this.mapping.blockAt(gap)?.block;
    const table = gap.closest("table");
    const tableId = table && this.mapping.blockAt(table)?.block.id;
    const grid = tableId ? this.#gridOf(tableId) : null;
    const layout = grid && layoutOf(grid);
    const r = row && layout?.rowIndex.get(row.id);
    if (!tableId || !grid || r === undefined) return;
    const gaps = [...gap.parentElement!.children].filter((el) => el.hasAttribute(GAP_ATTR));
    const run = layout!.gaps.get(r)?.[gaps.indexOf(gap)];
    if (!run) return;
    // Neighbouring empty slots are drawn as one; a cell elsewhere in the column shows where each is.
    const pressed = grid.cells.find((cell) => {
      if (cell.colspan !== 1 || cell.column < run.column || cell.column >= run.column + run.span) return false;
      const box = this.tree.get(cell.block.id)?.dom.getBoundingClientRect();
      return box !== undefined && event.clientX >= box.left && event.clientX < box.right;
    });
    event.preventDefault();
    if (!this.hasFocus()) this.root.focus({ preventScroll: true });
    this.run("insertCell", { tableId, row: r, column: pressed?.column ?? run.column });
  }

  /**
   * Whether an event comes from a custom block's element's own controls, which handle it themselves: any event inside an
   * atom block's element, and in a text or container block's element one that passes a shadow root or a part marked
   * `contenteditable="false"` on its way up. The rest of a text or container block's element is its editable content,
   * which the view handles.
   */
  #isFromCustomElement(event: Event): boolean {
    if (this.#customTypes.size === 0) return false;
    let isOutsideContent = false;
    const path = event.composedPath();
    for (const target of path) {
      if (target === this.root) return false;
      // A shadow root is a document fragment with a host; checked by shape so it works across windows.
      if ((target as Node).nodeType === 11 && "host" in target) isOutsideContent = true;
      if (!(target instanceof Element)) continue;
      const id = target.getAttribute(BLOCK_ATTR);
      const entry = id === null ? undefined : this.tree.get(id);
      // Focus in a control the path can't show (inside a closed shadow root) makes the element the focused one. In the block's
      // own text the editor keeps focus, even when the browser targets a clipboard event at the element.
      if (entry?.dom === target && this.#customTypes.has(entry.block.type)) return entry.kind === "atom" || isOutsideContent || (path[0] === target && this.#isFocusInside(target));
      if (target.getAttribute("contenteditable") === "false") isOutsideContent = true;
    }
    return false;
  }

  /** Whether the focused element (looking into open shadow roots) is `host` or inside it, and is not the editor itself. */
  #isFocusInside(host: Element): boolean {
    let active: Element | null = this.root.ownerDocument.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    if (!active || active === this.root) return false;
    for (let node: Node | null = active; node; node = node.parentNode ?? (node as ShadowRoot).host ?? null) if (node === host) return true;
    return false;
  }

  pointFromDOM(node: Node, offset: number): Point | null {
    return this.mapping.pointFromDOM(node, offset);
  }

  domFromPoint(point: Point): DOMPosition | null {
    this.#materializeNow(point.blockId);
    return this.mapping.domFromPoint(point);
  }

  selectionFromDOM(): Selection | null {
    return this.mapping.selectionFromDOM();
  }

  rectOf(target: Selection | BlockId): Rect | null {
    if (!this.root.isConnected) return null;
    this.#materializeNow(target);
    const hiddenId = typeof target === "string" ? target : target.kind === "text" ? target.head.blockId : target.blockIds[0];
    const closed = hiddenId === undefined ? null : this.#openToggles.hiding(this.controller.doc, hiddenId);
    // What a closed toggle hides has no box; its title is where it is.
    if (closed) return this.rectOf(closed.children![0]!.id);
    if (typeof target === "string") {
      const entry = this.tree.get(target);
      return entry ? toRect(entry.dom.getBoundingClientRect()) : null;
    }
    if (target.kind === "blocks") {
      const rects = target.blockIds.flatMap((id) => {
        const entry = this.tree.get(id);
        return entry ? [entry.dom.getBoundingClientRect()] : [];
      });
      return rects.length ? union(rects) : null;
    }
    const anchor = this.domFromPoint(target.anchor);
    const head = this.domFromPoint(target.head);
    if (!anchor || !head) return null;
    const range = this.root.ownerDocument.createRange();
    range.setStart(anchor.node, anchor.offset);
    range.setEnd(head.node, head.offset);
    if (range.collapsed && (anchor.node !== head.node || anchor.offset !== head.offset)) {
      range.setStart(head.node, head.offset);
      range.setEnd(anchor.node, anchor.offset);
    }
    let rect = range.getBoundingClientRect();
    if (range.collapsed && rect.width === 0 && rect.height === 0) {
      // A caret in an empty line or next to a <br> has no box of its own; use the line's start.
      const entry = this.tree.get(target.head.blockId);
      const rects = range.getClientRects();
      if (rects.length) rect = rects[0]!;
      else if (entry) {
        const box = entry.contentDOM.getBoundingClientRect();
        return { x: box.x, y: box.y, width: 0, height: box.height };
      }
    }
    return toRect(rect);
  }

  findText(query: string, options: { readonly matchCase?: boolean; readonly wholeWord?: boolean } = {}): readonly TextRange[] {
    return findText(this.controller.doc, query, { ...options, leavesOut: (block) => this.tree.isShownAsUnknown(block) });
  }

  showFoundText(matches: readonly TextRange[], current?: TextRange, findInBlock?: FindInBlock): void {
    this.#foundText.show(matches, current, (id) => findBlock(this.controller.doc, id)?.content, findInBlock);
  }

  scrollToText({ blockId, from, to }: TextRange, cover?: Element): void {
    const start = this.domFromPoint({ blockId, offset: from });
    const end = this.domFromPoint({ blockId, offset: to });
    if (!start || !end) return;
    const range = this.root.ownerDocument.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    scrollToRange(range, cover);
  }

  drawnRangeOf(selection: Selection): Range | null {
    const isText = selection.kind === "text";
    const anchor = this.#drawnEnd(isText ? selection.anchor : { blockId: selection.blockIds[0]!, offset: 0 }, isText);
    const head = this.#drawnEnd(isText ? selection.head : { blockId: selection.blockIds[selection.blockIds.length - 1]!, offset: 0 }, isText);
    // Both behind one placeholder: nothing between them is drawn.
    if (!anchor || !head || (anchor.placeholder && anchor.placeholder === head.placeholder)) return null;
    const range = this.root.ownerDocument.createRange();
    range.setStart(anchor.before.node, anchor.before.offset);
    range.setEnd(head.after.node, head.after.offset);
    // An end set before the start takes the start along: the head comes first.
    if (range.startContainer !== anchor.before.node || range.startOffset !== anchor.before.offset) {
      range.setStart(head.before.node, head.before.offset);
      range.setEnd(anchor.after.node, anchor.after.offset);
    }
    return range;
  }

  /** Where a selection's end is: at its point in drawn text, else around the block or the placeholder holding its place. */
  #drawnEnd(point: Point, isText: boolean): { before: DOMPosition; after: DOMPosition; placeholder?: HTMLElement | undefined } | null {
    const at = isText ? this.mapping.domFromPoint(point) : null;
    if (at) return { before: at, after: at };
    const drawn = this.tree.get(point.blockId)?.dom;
    const placeholder = drawn ? undefined : this.#placeholderOf(point.blockId);
    const el = drawn ?? placeholder;
    if (!el?.parentNode) return null;
    const around = this.root.ownerDocument.createRange();
    around.selectNode(el);
    return {
      before: { node: around.startContainer, offset: around.startOffset },
      after: { node: around.endContainer, offset: around.endOffset },
      placeholder,
    };
  }

  #placeholderOf(blockId: BlockId): HTMLElement | undefined {
    if (!this.tree.hasDeferred) return undefined;
    const { doc } = this.controller;
    let place = findPlace(doc, blockId);
    while (place && place.parentId !== null) place = findPlace(doc, place.parentId);
    return place && this.tree.placeholderAt(doc.blocks, place.index);
  }

  focus(): void {
    this.root.focus({ preventScroll: true });
    this.mapping.setDOMSelection(this.controller.selection);
  }

  // ---- Commands ---------------------------------------------------------------------------

  /** With `hasFallback`, the input does something else when the command is refused, so nobody is told. */
  run(command: string, args?: Readonly<Record<string, unknown>>, hasFallback = false): boolean {
    if (this.#isReadOnly && command !== READING_COMMAND) return false;
    if (command === "undo" && this.#waitingPastes.takeBack()) return true;
    const result = this.controller.run(command, args);
    if (!result.ok && !hasFallback) this.tellRefused({ command, error: result.error });
    return result.ok;
  }

  /** Runs a key's command. Returns whether the browser may act on the key instead: not when only suggestion mode is in the way. */
  #isLeftToBrowser({ command, args, fallThrough }: KeyBinding): boolean {
    if (!fallThrough || (this.#isReadOnly && command !== READING_COMMAND)) {
      this.run(command, args);
      return fallThrough === true;
    }
    const result = this.controller.run(command, args);
    if (result.ok) return false;
    if (result.error.code !== "suggestion_unsupported") return true;
    this.tellRefused({ command, error: result.error });
    return false;
  }

  tellRefused(refused: RefusedEdit): void {
    try {
      this.#onEditRefused?.(refused);
    } catch (error) {
      // The input's handling goes on, so the DOM and the EditContext still end up as the document is.
      reportThrown(error);
    }
  }

  toggleTask(blockId: BlockId): boolean {
    this.run("toggleChecked", { blockId });
    return findBlock(this.controller.doc, blockId)?.attrs?.checked === true;
  }

  isToggleOpen(blockId: BlockId): boolean {
    return this.#openToggles.has(blockId);
  }

  setToggleOpen(blockId: BlockId, isOpen: boolean): void {
    this.#openToggles.set(blockId, isOpen);
    this.#showToggle(blockId);
    // A caret in what is hidden now goes to the end of the title.
    const { doc, selection } = this.controller;
    const id = selection.kind === "text" ? selection.head.blockId : selection.blockIds[0];
    if (isOpen || id === undefined || this.#openToggles.hiding(doc, id) === null) return;
    const title = findBlock(doc, blockId)?.children?.[0];
    if (!title) return;
    const end = { blockId: title.id, offset: blockText(title).length };
    this.setSelection(title.content ? { kind: "text", anchor: end, head: end } : { kind: "blocks", blockIds: [title.id] });
  }

  #showToggle(blockId: BlockId): void {
    const dom = this.tree.get(blockId)?.dom;
    if (dom) showToggleOpen(dom, this.#openToggles.has(blockId));
  }

  /** Mod+Enter in a toggle opens or closes it, unless the app gave the key another use. */
  #handleToggleKey(event: KeyboardEvent): boolean {
    const name = keyNameOf(event, this.#isApple);
    if (name !== normalizeKeyName("Mod-Enter", this.#isApple) || this.#ownKeys.has(name)) return false;
    this.readDOMSelection();
    const { doc, selection } = this.controller;
    const id = selection.kind === "text" ? selection.head.blockId : selection.blockIds[0];
    const toggle = id === undefined ? null : toggleAround(doc, id);
    if (!toggle) return false;
    this.setToggleOpen(toggle.id, !this.isToggleOpen(toggle.id));
    event.preventDefault();
    return true;
  }

  insertTyped(text: string): void {
    if (!this.run("insertText", { text })) return;
    const { selection } = this.controller;
    if (isCaret(selection)) this.#applyInputRules(selection.head);
  }

  breakLine(command: "splitBlock" | "insertHardBreak"): void {
    const { selection } = this.controller;
    if (this.run(command) && isCaret(selection)) this.#applyInputRules(selection.head, true);
  }

  /** Runs the first rule that applies to the text before `end`: the caret, or where the line that was just left ends. */
  #applyInputRules(end: Point, isLineEnd = false): void {
    const rules = isLineEnd ? this.#inputRules.filter((rule) => rule.runsAtLineEnd) : this.#inputRules;
    const entry = rules.length ? this.tree.get(end.blockId) : undefined;
    if (!entry || entry.kind !== "text" || this.#isCode(entry.block.type)) return;
    const before = blockText(entry.block).slice(0, end.offset);
    for (const rule of rules) {
      const match = rule.match.exec(before);
      if (!match) continue;
      const from = end.offset - match[0].length;
      if (rule.apply({ controller: this.controller, actor: this.#actor, blockId: end.blockId, from, to: end.offset, match, ...(isLineEnd ? { isLineEnd } : {}) })) return;
    }
  }

  /** Whether the caret is in code, where pasted text stays literal. */
  #isCaretInCode(): boolean {
    const sel = this.controller.selection;
    const entry = sel.kind === "text" ? this.tree.get(sel.head.blockId) : undefined;
    return !!entry && this.#isCode(entry.block.type);
  }

  /** Text typed here is literal (code): Markdown shortcuts must not fire. */
  #isCode(blockType: string): boolean {
    if (blockType === "code_block" || this.#schema?.blocks[blockType]?.marks?.length === 0) return true;
    return this.controller.activeMarks().some((m) => m.type === "code");
  }

  replaceInBlock(blockId: BlockId, change: TextChange): void {
    const target: Selection = { kind: "text", anchor: { blockId, offset: change.from }, head: { blockId, offset: change.to } };
    const current = this.controller.selection;
    // Re-applying an equal selection would drop marks toggled on the caret (Mod-b, then compose).
    if (current.kind !== "text" || !sameRange(current, target)) this.setSelection(target);
    if (change.text) this.run("insertText", { text: change.text });
    else if (change.from < change.to) this.run("deleteSelection");
  }

  /**
   * Pastes clipboard data: with a "paste" command, through it; else blocks copied from an editor as they were; else
   * pasted HTML as blocks (when it can be read and fits), else the plain text, each line a block, in one step.
   */
  #paste(data: DataTransfer | null): void {
    const read = (type: string) => data?.getData(type) ?? "";
    this.#pasteContent({ html: read("text/html"), text: read("text/plain"), copied: read(BLOCKS_TYPE) });
  }

  /** `state` says what came of loading the reader, for a paste that waited for it. */
  #pasteContent(content: PastedContent, state?: "loaded" | "failed"): void {
    const { html, text } = content;
    const copied = this.#isCaretInCode() ? null : readBlocks(content.copied, this.root.ownerDocument.baseURI, this.#schema);
    // Text alone can still be a line one of the custom blocks knows, such as an address.
    const isText = !copied || (copied.length === 1 && copied[0]!.content !== undefined);
    if (isText && this.#customBlocks.length > 0 && !this.#isCaretInCode() && pasteCustomBlock(this.controller, this.#actor, this.#customBlocks, text)) return;
    const args = { html, text };
    if (this.controller.can("paste", args)) {
      this.run("paste", args);
      return;
    }
    let isTooLarge = false;
    if (copied) {
      const result = this.#insertBlocks(copied, html !== "" || text !== "", true);
      if (result === "pasted") return;
      isTooLarge = result === "too large";
    }
    const isRead = !this.#isCaretInCode() && ((html !== "" && !!this.#readPastedHtml) || (text.includes("\t") && !!this.#readPastedText));
    const loading = isRead && !state ? this.#loadPasteReader?.(html && this.#readPastedHtml ? "html" : "text") : null;
    if (loading) return void this.#pasteAfter(loading, content);
    const canRead = state !== "failed";
    if (html && canRead && this.#readPastedHtml && !this.#isCaretInCode()) {
      const result = this.#pasteHtml(html, text !== "");
      if (result === "pasted") return;
      isTooLarge ||= result === "too large";
    }
    if (canRead && this.#readPastedText && !this.#isCaretInCode()) {
      const result = this.#pasteTextBlocks(text);
      if (result === "too large") isTooLarge = true;
      if (result === "pasted") return isTooLarge ? this.#onPasteLoss?.("formatting") : undefined;
    }
    if (text) {
      const lines = text.replace(/\r\n?/g, "\n");
      const pasted = this.controller.run("insertText", { text: lines });
      if (!pasted.ok && pasted.error.code === "suggestion_unsupported" && this.#pasteLines(lines.split("\n"))) return;
      if (!pasted.ok && pasted.error.code === "too_large") return this.#onPasteLoss?.("too large");
      if (!pasted.ok) {
        this.tellRefused({ command: "insertText", error: pasted.error });
        return this.#onPasteLoss?.("refused");
      }
    }
    if (isTooLarge) this.#onPasteLoss?.(text ? "formatting" : "too large");
    else if (!canRead && isRead) this.#onPasteLoss?.(text ? "formatting not loaded" : "not loaded");
  }

  /** Keeps a paste until what reads it is loaded, or can't be. */
  async #pasteAfter(loading: Promise<unknown>, content: PastedContent): Promise<void> {
    const { doc, schema, selection } = this.controller;
    const paste = this.#waitingPastes.add(content, doc, schema, selection);
    paste.state = await loading.then(
      () => "loaded" as const,
      () => "failed" as const,
    );
    this.#pasteLoaded();
  }

  /** Puts in the pastes that waited and can go in now. A composition ends first: until then the text is the input method's. */
  #pasteLoaded(): void {
    if (this.isComposing || this.#compositionBlock) return;
    const { controller } = this;
    // selectionchange can still be on its way.
    if (this.hasFocus()) this.readDOMSelection();
    for (let next = this.#waitingPastes.take(controller.doc, controller.schema, controller.selection); next; next = this.#waitingPastes.take(controller.doc, controller.schema, controller.selection)) {
      const { paste, place } = next;
      if (!place) {
        this.#onPasteLoss?.("refused");
        continue;
      }
      // Whoever typed or went elsewhere meanwhile stays there. Else the caret goes to the end of what is pasted, as always.
      let stay = sameSelection(controller.selection, place) ? null : controller.selection;
      const unsubscribe = controller.subscribe((change) => {
        for (const op of change.transaction.ops) stay &&= mapSelection(stay, { op });
      });
      this.setSelection(place);
      this.#pasteContent(paste.content, paste.state === "failed" ? "failed" : "loaded");
      unsubscribe();
      this.#waitingPastes.goAfter(place, controller.selection);
      if (stay && checkSelection(controller.doc, stay).ok) this.setSelection(stay);
      else if (this.hasFocus()) this.showCaret();
    }
  }

  /** Inserts the blocks pasted plain text reads as, if it stands for more than lines. Unless "pasted", the document is untouched. */
  #pasteTextBlocks(text: string): "pasted" | "too large" | "only lines" {
    let blocks: readonly Block[] | null;
    try {
      blocks = this.#readPastedText!(text);
    } catch {
      return "too large";
    }
    const first = blocks?.[0];
    if (!blocks || !first) return "only lines";
    // Plain text takes the look of the block it goes into, the first one selected, so an empty heading stays one.
    const { selection } = this.controller;
    const ends = selection?.kind === "text" ? [this.tree.get(selection.anchor.blockId), this.tree.get(selection.head.blockId)] : [];
    const isMadeUpwards = !!ends[0] && !!ends[1] && !!(ends[0].dom.compareDocumentPosition(ends[1].dom) & Node.DOCUMENT_POSITION_PRECEDING);
    const target = ends[isMadeUpwards ? 1 : 0]?.block;
    const isPlainLine = first.type === (this.#schema?.defaultBlock ?? "paragraph") && first.attrs === undefined;
    if (isPlainLine && target?.content?.length === 0) blocks = [{ ...first, type: target.type }, ...blocks.slice(1)];
    const pasted = this.controller.run("insertContent", { blocks });
    if (pasted.ok) return "pasted";
    return pasted.error.code === "too_large" ? "too large" : "only lines";
  }

  /** Pastes lines as blocks: while suggesting, that can go over a selection across list items, where typed line breaks can't. */
  #pasteLines(lines: readonly string[]): boolean {
    const type = this.#schema?.defaultBlock ?? "paragraph";
    return lines.length > 1 && this.run("insertContent", { blocks: lines.map((line, i): Block => ({ id: `line-${i}`, type, content: line ? [{ text: line }] : [] })) }, true);
  }

  /** Inserts the blocks pasted HTML reads as. "too large": it can't be read or holds too much. */
  #pasteHtml(html: string, hasText: boolean): "pasted" | "too large" | "nothing fits" {
    let blocks: readonly Block[] | null;
    try {
      blocks = this.#readPastedHtml!(html);
    } catch {
      return "too large";
    }
    if (!blocks) return "too large";
    return blocks.length === 0 ? "nothing fits" : this.#insertBlocks(blocks, hasText);
  }

  /**
   * Inserts pasted blocks. A block refused where the caret is gives what is in it. Unless "pasted", the document is
   * untouched: they are "too large", or nothing in them fits, which without `hasMore` to paste instead is a refused edit.
   */
  #insertBlocks(blocks: readonly Block[], hasMore: boolean, isCopied = false): "pasted" | "too large" | "nothing fits" {
    const pasted = this.controller.run("insertContent", { blocks, isCopied });
    if (pasted.ok) return "pasted";
    if (pasted.error.code === "too_large") return "too large";
    // While suggesting, blocks the schema doesn't know can't go in. The HTML says that something was there.
    if (isCopied && hasMore && this.controller.isActive("suggesting")) return "nothing fits";
    const fitting = fittingBlocks(blocks, (some) => this.controller.can("insertContent", { blocks: some, isCopied }), this.#schema?.defaultBlock ?? "paragraph");
    const saysSomething = fitting.some((block) => !block.content || block.content.length > 0);
    if (saysSomething && this.run("insertContent", { blocks: fitting, isCopied }, true)) return "pasted";
    if (!hasMore) this.tellRefused({ command: "insertContent", error: pasted.error });
    return "nothing fits";
  }

  handleShortcut(event: KeyboardEvent): boolean {
    const binding = this.#keymap.get(keyNameOf(event, this.#isApple));
    if (!binding) return false;
    this.readDOMSelection();
    if (this.#isLeftToBrowser(binding)) return false;
    event.preventDefault();
    return true;
  }

  // ---- Tables -----------------------------------------------------------------------------

  /**
   * Keys that move between cells (docs/accessibility.md, Tables). Tab and Shift+Tab go to the next
   * and previous cell, selecting its text; Tab in the last cell adds a row. With cells selected,
   * an arrow puts the caret in the cell reached last and Shift+arrow grows the selection by a
   * cell. Left and Right at a cell's edge go to the previous or next cell in reading order, Up
   * and Down on a cell's first or last line to the cell above or below (Chromium's own caret
   * movement stops or wanders at cell edges). Other arrows are the browser's; a range it
   * stretches across cells becomes a cell selection (SelectionMapping).
   */
  #handleTableKey(event: KeyboardEvent): boolean {
    const name = keyNameOf(event, this.#isApple);
    if (this.#ownKeys.has(name)) return false;
    const isTab = name === "Tab" || name === "Shift-Tab";
    const isSelectAll = name === normalizeKeyName("Mod-a", this.#isApple);
    // Escape belongs to an open popup before it selects the cell. The popup's owner (the text box, or the element holding it, as <molat-editor> does for the slash menu) has aria-controls, and aria-expanded="false" when closed.
    const popupOwner = this.root.closest("[aria-controls]");
    const isEscape = name === "Escape" && !event.defaultPrevented && (popupOwner === null || popupOwner.getAttribute("aria-expanded") === "false");
    const arrow = ARROWS[name.replace(/^Shift-/, "")];
    if (!isTab && !arrow && !isSelectAll && !isEscape) return false;
    // Read-only there is no caret to see: Tab goes to the next link or control, and arrows scroll.
    if (this.#isReadOnly && (isTab || (arrow && !name.startsWith("Shift-")))) return false;
    // Also for #selectAllInModel, which runs after this: selectAll widens from the current selection.
    this.readDOMSelection();
    const sel = this.controller.selection;
    const ends = this.mapping.cellEnds(sel);
    const isShift = name.startsWith("Shift-");
    let handled = false;
    if (isSelectAll) handled = this.#isInCellOrCaption(sel, ends) && this.run("selectAll");
    else if (isEscape) handled = this.#selectCaretCell(sel);
    else if (isTab) handled = this.#tabToCell(name === "Tab", sel, ends?.head);
    else if (arrow && ends) handled = this.#arrowFromCells(arrow, isShift, ends);
    else if ((arrow === "left" || arrow === "right") && !isShift && sel.kind === "text") handled = this.#arrowOverCellEdge(arrow, sel);
    else if (arrow && !isShift && sel.kind === "blocks") handled = this.#arrowOutOfTextlessCell(arrow, sel);
    else if ((arrow === "up" || arrow === "down") && !isShift && sel.kind === "text") handled = this.#arrowOverColumnEdge(arrow === "up", sel) || this.#arrowOverRowEdge(arrow, sel);
    if (handled) event.preventDefault();
    return handled;
  }

  /** Whether the selection is in one cell or caption, or is a selection of cells: Mod+A then selects the cell's text first. */
  #isInCellOrCaption(sel: Selection, ends: { anchor: BlockId; head: BlockId } | null): boolean {
    if (ends) return true;
    if (sel.kind !== "text") return false;
    return this.tree.get(sel.head.blockId)?.block.type === "table_caption" || this.mapping.cellsAround(sel.head.blockId).length > 0;
  }

  /** Escape: a selection inside one cell becomes a selection of that cell. */
  #selectCaretCell(sel: Selection): boolean {
    if (sel.kind !== "text") return false;
    const at = this.mapping.cellsAround(sel.head.blockId)[0];
    if (!at || this.mapping.cellsAround(sel.anchor.blockId)[0]?.place.block.id !== at.place.block.id) return false;
    const cellId = at.place.block.id;
    const selection: Selection = { kind: "blocks", blockIds: [cellId] };
    this.mapping.noteCellEnds(selection, cellId, cellId);
    this.setSelection(selection);
    this.mapping.setDOMSelection(selection);
    return true;
  }

  #tabToCell(isForward: boolean, sel: Selection, cellHead: BlockId | undefined): boolean {
    const id = cellHead ?? (sel.kind === "text" ? sel.head.blockId : sel.blockIds[sel.blockIds.length - 1]!);
    const entry = this.tree.get(id);
    if (entry?.block.type === "table_caption") {
      // The caption comes before the cells.
      const table = this.mapping.blockAt(entry.dom.parentNode ?? entry.dom);
      const grid = table?.block.type === "table" ? this.#gridOf(table.block.id) : null;
      const first = grid?.cells[0];
      if (!isForward || !first) return false;
      this.#enterCell(first.block, "all");
      return true;
    }
    const at = this.mapping.cellsAround(id)[0];
    if (!at) return false;
    // In a list inside the cell, Tab indents and Shift+Tab outdents when they can.
    if (sel.kind === "text" && this.#isInListWithin(id, at.place.block.id) && this.run(isForward ? "indent" : "outdent", undefined, true)) return true;
    const index = at.grid.cells.findIndex((cell) => cell.block.id === at.place.block.id);
    const target = at.grid.cells[index + (isForward ? 1 : -1)];
    const gap = gapBeside(at.grid, at.place, isForward);
    // Where no cell can be added, as in suggestion mode, the empty slot is passed over.
    if (gap && this.run("insertCell", { tableId: at.table.id, ...gap }, true)) return true;
    if (target) {
      this.#enterCell(target.block, "all");
      return true;
    }
    if (!isForward) {
      const caption = at.grid.caption;
      if (!caption) return false;
      this.#enterCell(caption, "all");
      return true;
    }
    // Tab in the last cell adds a row and goes to its first cell; where no row can be added, it stays.
    const cellId = at.place.block.id;
    if (!this.run("insertRowAfter", { cellId })) return true;
    const grid = this.#gridOf(at.table.id);
    const newRow = at.place.row + at.place.rowspan;
    const first = grid?.cells.find((cell) => cell.row === newRow);
    if (first) this.#enterCell(first.block, "all");
    return true;
  }

  #arrowFromCells(direction: Direction, isExtending: boolean, ends: { anchor: BlockId; head: BlockId }): boolean {
    const at = this.mapping.cellsAround(ends.head).find((cell) => cell.place.block.id === ends.head);
    if (!at) return false;
    if (!isExtending) {
      this.#enterCell(at.place.block, direction === "left" || direction === "up" ? "start" : "end");
      return true;
    }
    const anchor = at.grid.placeOfCell(ends.anchor);
    const next = cellToward(at.grid, at.place, direction);
    if (!anchor || !next) return true;
    const selection: Selection = { kind: "blocks", blockIds: cellsBetween(at.grid, anchor, next) };
    this.mapping.noteCellEnds(selection, ends.anchor, next.block.id);
    this.setSelection(selection);
    this.mapping.setDOMSelection(selection);
    return true;
  }

  /**
   * A collapsed caret at the end of a cell (Right) or its start (Left) goes to the start of the next
   * cell or the end of the previous one, in reading order, with the caption first, and past the
   * last (or first) to the text after (or before) the table. In right-to-left text the keys swap.
   */
  #arrowOverCellEdge(arrow: "left" | "right", sel: Selection & { kind: "text" }): boolean {
    const { head } = sel;
    if (head.blockId !== sel.anchor.blockId || head.offset !== sel.anchor.offset) return false;
    const entry = this.tree.get(head.blockId);
    if (!entry) return false;
    const view = this.root.ownerDocument.defaultView;
    const isRtl = view?.getComputedStyle(entry.dom).direction === "rtl";
    const isForward = (arrow === "right") !== isRtl;
    const length = blockText(entry.block).length;
    const at = this.mapping.cellsAround(head.blockId)[0];
    const region: Block | undefined = entry.block.type === "table_caption" ? entry.block : at?.place.block;
    if (!region) return false;
    const text = this.#openToggles.shownEnds(region);
    if (!text) return false;
    const isAtEdge = isForward ? text.last.id === head.blockId && head.offset === length : text.first.id === head.blockId && head.offset === 0;
    if (!isAtEdge) return false;
    let target: Block | null = null;
    let tableId: BlockId | null = null;
    if (region.type === "table_caption") {
      const table = this.mapping.blockAt(entry.dom.parentNode ?? entry.dom);
      tableId = table?.block.type === "table" ? table.block.id : null;
      const grid = tableId ? this.#gridOf(tableId) : null;
      target = isForward ? (grid?.cells[0]?.block ?? null) : null;
    } else if (at) {
      tableId = at.table.id;
      const index = at.grid.cells.findIndex((cell) => cell.block.id === region.id);
      target = at.grid.cells[index + (isForward ? 1 : -1)]?.block ?? (isForward ? null : at.grid.caption);
    }
    return this.#arrowToCellOrOut(isForward, target, tableId);
  }

  /**
   * An arrow with the content of a cell without text selected (an image, a rule): Left and Right go
   * to the previous or next cell in reading order, Up and Down to the cell above or below.
   */
  #arrowOutOfTextlessCell(arrow: Direction, sel: Selection & { kind: "blocks" }): boolean {
    const at = this.mapping.cellsAround(sel.blockIds[0]!)[0];
    if (!at || textEnds(at.place.block) || !sel.blockIds.every((id) => this.mapping.cellsAround(id)[0]?.place.block.id === at.place.block.id)) return false;
    if (arrow === "up" || arrow === "down") {
      const isUp = arrow === "up";
      return this.#arrowToCellOrOut(!isUp, cellToward(at.grid, at.place, arrow)?.block ?? (isUp ? at.grid.caption : null), at.table.id);
    }
    const cellDom = this.tree.get(at.place.block.id)?.dom;
    const isRtl = !!cellDom && this.root.ownerDocument.defaultView?.getComputedStyle(cellDom).direction === "rtl";
    const isForward = (arrow === "right") !== isRtl;
    const index = at.grid.cells.findIndex((cell) => cell.block.id === at.place.block.id);
    const target = at.grid.cells[index + (isForward ? 1 : -1)]?.block ?? (isForward ? null : at.grid.caption);
    return this.#arrowToCellOrOut(isForward, target, at.table.id);
  }

  /** Into `target` (at its start going forward, its end going back), else out of the table to the text after or before it: a new line when it ends the document. */
  #arrowToCellOrOut(isForward: boolean, target: Block | null, tableId: BlockId | null): boolean {
    if (target) return this.#enterCell(target, isForward ? "start" : "end");
    if (!tableId) return false;
    const around = this.mapping.textBlockNeighbours(tableId);
    const id = isForward ? around.after : around.before;
    // What a closed toggle hides is passed over, to its title.
    const title = id ? this.#openToggles.hiding(this.controller.doc, id)?.children?.[0] : undefined;
    const outside = (title && this.#openToggles.shownEnds(title)?.last) ?? (id ? this.tree.get(id)?.block : undefined);
    if (!outside) return isForward && !blockBeside(this.controller.doc, tableId, true) && this.#addLineAfter(tableId);
    const point = { blockId: outside.id, offset: isForward ? 0 : blockText(outside).length };
    this.setSelection({ kind: "text", anchor: point, head: point });
    return true;
  }

  /**
   * A collapsed caret on the first line of a cell (Up) or its last line (Down) goes to the cell
   * above or below, the one under the caret when the cell spans columns: to its end going up, its
   * start going down. Past the first or last row it goes to the caption or the text around the table.
   */
  #arrowOverRowEdge(arrow: "up" | "down", sel: Selection & { kind: "text" }): boolean {
    const { head } = sel;
    if (head.blockId !== sel.anchor.blockId || head.offset !== sel.anchor.offset) return false;
    const at = this.mapping.cellsAround(head.blockId)[0];
    if (!at) return false;
    const text = this.#openToggles.shownEnds(at.place.block);
    if (!text) return false;
    const isUp = arrow === "up";
    const edgeBlock = isUp ? text.first : text.last;
    if (edgeBlock.id !== head.blockId) return false;
    const caretRect = this.rectOf(sel);
    if (!this.#isOnLineOf(caretRect, { blockId: edgeBlock.id, offset: isUp ? 0 : blockText(edgeBlock).length })) return false;
    // The cell in the next row under the caret: a merged cell spans several columns.
    let target: Block | null = null;
    const row = isUp ? at.place.row - 1 : at.place.row + at.place.rowspan;
    if (row >= 0 && row < at.grid.rows.length) {
      for (let c = at.place.column; c < at.place.column + at.place.colspan && caretRect; c++) {
        const cell = at.grid.cellAt(row, c);
        const box = cell ? this.rectOf(cell.block.id) : null;
        if (cell && box && caretRect.x >= box.x && caretRect.x < box.x + box.width) target = cell.block;
      }
      target ??= cellToward(at.grid, at.place, arrow)?.block ?? null;
    }
    if (!target && isUp) target = at.grid.caption;
    return this.#arrowToCellOrOut(!isUp, target, at.table.id);
  }

  /** Tab on a selected table of contents goes to its first line. */
  #tabIntoContents(event: KeyboardEvent): boolean {
    const sel = this.controller.selection;
    if (event.key !== "Tab" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || sel.kind !== "blocks" || sel.blockIds.length !== 1) return false;
    const entry = this.tree.get(sel.blockIds[0]!);
    if (entry?.block.type !== "table_of_contents" || !this.#contents.focus(entry.dom)) return false;
    event.preventDefault();
    return true;
  }

  /** Whether the caret at `caretRect` is on the same line as `point`. True when nothing can be measured. */
  #isOnLineOf(caretRect: Rect | null, point: Point): boolean {
    const rect = this.rectOf({ kind: "text", anchor: point, head: point });
    return !caretRect || !rect || Math.abs(caretRect.y - rect.y) <= Math.max(1, rect.height / 2);
  }

  /**
   * An arrow at the edge of the text beside an image, a video, a sound, a file, an equation or a table of contents selects it, which
   * the browser's caret would pass over. From one, it goes on to what is beside it.
   */
  #arrowToAtom(event: KeyboardEvent): boolean {
    const arrow = ARROWS[event.key];
    if (!arrow || this.#isReadOnly || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return false;
    this.readDOMSelection();
    const sel = this.controller.selection;
    const id = sel.kind === "text" ? sel.head.blockId : sel.blockIds[0];
    const from = id === undefined ? undefined : this.tree.get(id);
    if (!from) return false;
    const isAcross = arrow === "left" || arrow === "right";
    const isRtl = isAcross && this.root.ownerDocument.defaultView?.getComputedStyle(from.dom).direction === "rtl";
    const isForward = arrow === "down" || (isAcross && (arrow === "right") !== isRtl);
    if (sel.kind === "blocks") {
      if (sel.blockIds.length > 1 || from.kind !== "atom") return false;
    } else {
      const edge = { blockId: from.block.id, offset: isForward ? blockText(from.block).length : 0 };
      if (sel.anchor.blockId !== edge.blockId || sel.anchor.offset !== sel.head.offset) return false;
      if (isAcross ? sel.head.offset !== edge.offset : !this.#isOnLineOf(this.rectOf(sel), edge)) return false;
    }
    const { doc } = this.controller;
    let next = blockBeside(doc, from.block.id, isForward);
    // What a closed toggle hides is passed over, and dividers are.
    let passesHidden = false;
    for (let toggle: Block | null; next; next = blockBeside(doc, toggle && !isForward ? toggle.children![1]!.id : (toggle ?? next).id, isForward)) {
      toggle = this.#openToggles.hiding(doc, next.id);
      if (toggle) passesHidden = true;
      else if (next.type !== "horizontal_rule") break;
    }
    if (next && (arrowStops.has(next.type) || (sel.kind === "blocks" && !next.content))) {
      const selection: Selection = { kind: "blocks", blockIds: [next.id] };
      this.setSelection(selection);
      this.mapping.setDOMSelection(selection);
    } else if (next?.content && (sel.kind === "blocks" || (passesHidden && isAcross))) {
      const point = { blockId: next.id, offset: isForward ? 0 : blockText(next).length };
      this.setSelection({ kind: "text", anchor: point, head: point });
    } else if (next || sel.kind !== "blocks") return false;
    event.preventDefault();
    return true;
  }

  /** Left or Right beside a formula in the text selects it, so the next key can open or remove it. */
  #arrowToInlineMath(event: KeyboardEvent): boolean {
    const arrow = ARROWS[event.key];
    if ((arrow !== "left" && arrow !== "right") || this.#isReadOnly || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return false;
    this.readDOMSelection();
    const sel = this.controller.selection;
    if (sel.kind !== "text" || sel.anchor.blockId !== sel.head.blockId || sel.anchor.offset !== sel.head.offset) return false;
    const { blockId, offset } = sel.head;
    const entry = this.tree.get(blockId);
    if (!entry?.block.content) return false;
    const isRtl = this.root.ownerDocument.defaultView?.getComputedStyle(entry.dom).direction === "rtl";
    const from = (arrow === "right") !== isRtl ? offset : offset - 1;
    const atom = from < 0 ? undefined : sliceInlines(entry.block.content, from, from + 1)[0];
    if (!atom || !("type" in atom) || atom.type !== INLINE_MATH) return false;
    const selection: Selection = { kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: from + 1 } };
    this.setSelection(selection);
    this.mapping.setDOMSelection(selection);
    event.preventDefault();
    return true;
  }

  /**
   * A collapsed caret on the first line of a column (Up) or its last line (Down) goes to the column shown above or
   * below it, else past the columns: the browser would go to the one beside it, which comes next in the text.
   */
  #arrowOverColumnEdge(isUp: boolean, sel: Selection & { kind: "text" }): boolean {
    const { head, anchor } = sel;
    if (head.blockId !== anchor.blockId || head.offset !== anchor.offset) return false;
    const { doc } = this.controller;
    let columnId: BlockId | undefined;
    let top = head.blockId;
    for (let parent = findPlace(doc, top)?.parentId; parent != null; parent = findPlace(doc, parent)?.parentId) [columnId, top] = [top, parent];
    const layout = findBlock(doc, top);
    if (layout?.type !== COLUMNS) return false;
    const shown = layout.children!.flatMap((block): ShownColumn[] => {
      const rect = this.rectOf(block.id);
      return rect ? [{ block, rect }] : [];
    });
    const from = shown.find(({ block }) => block.id === columnId);
    const text = from && this.#openToggles.shownEnds(from.block);
    if (!text) return false;
    const caretRect = this.rectOf(sel);
    if (!this.#isOnLineOf(caretRect, isUp ? { blockId: text.first.id, offset: 0 } : { blockId: text.last.id, offset: blockText(text.last).length })) return false;
    return this.#arrowToCellOrOut(!isUp, columnToward(shown, from, isUp, caretRect?.x ?? 0)?.block ?? null, top);
  }

  /**
   * Puts the selection in a cell or caption: all its text, or a caret at its start or end. A cell
   * without text (only an image or a rule) gets its blocks selected, so the next key moves on.
   */
  #enterCell(block: Block, where: "all" | "start" | "end"): boolean {
    const text = where === "end" ? this.#openToggles.shownEnds(block) : textEnds(block);
    if (!text) {
      const blockIds = (block.children ?? []).map((child) => child.id);
      if (blockIds.length === 0) return false;
      const selection: Selection = { kind: "blocks", blockIds };
      this.setSelection(selection);
      this.mapping.setDOMSelection(selection);
      return true;
    }
    const start = { blockId: text.first.id, offset: 0 };
    const end = { blockId: text.last.id, offset: blockText(text.last).length };
    this.setSelection({ kind: "text", anchor: where === "end" ? end : start, head: where === "start" ? start : end });
    return true;
  }

  #gridOf(tableId: BlockId) {
    const table = this.tree.get(tableId)?.block;
    const grid = table ? gridOf(table) : null;
    return grid?.ok ? grid.value : null;
  }

  /** Whether a block sits in a list item inside the cell (not a list around the table). */
  #isInListWithin(id: BlockId, cellId: BlockId): boolean {
    const cell = this.tree.get(cellId)?.dom;
    for (let n: Node | null = this.tree.get(id)?.dom ?? null; n && n !== cell; n = n.parentNode) {
      const entry = n.nodeType === 1 ? this.mapping.blockAt(n) : undefined;
      if (entry?.dom === n && (entry.block.type === "list_item" || entry.block.type === "task_item")) return true;
    }
    return false;
  }

  // ---- Events -----------------------------------------------------------------------------

  #onKeyDown(event: KeyboardEvent): void {
    // Later, it would take what this key selects for what the press left.
    this.#finishPress();
    this.#isKeyMovingCaret = event.key in LEAVING_KEYS;
    if (this.#isKeyMovingCaret) this.#hasPressedLines = false;
    // Before the browser acts on this key: from a caret it left on a divider, it would type nothing.
    if (this.#finishLeaving) this.readDOMSelection();
    // keyCode 229: the key went to an input method (also how Android keyboards send every key).
    // Nothing to do yet: input, if any, follows as beforeinput or a composition.
    if (this.isComposing || event.isComposing || event.keyCode === 229 || this.#isFromCustomElement(event)) return;
    // Something else on the page used the key, as a menu does Tab to choose.
    if (event.defaultPrevented) return;
    // A player that was used has the focus, and keys of its own.
    if (isPlayer(event.target)) return;
    this.#commitComposition();
    if (this.#handleTableKey(event) || this.#handleToggleKey(event) || this.#arrowToAtom(event) || this.#arrowToInlineMath(event) || this.#tabIntoContents(event)) return;
    if (this.handleShortcut(event)) return;
    if (this.#selectAllInModel(event)) return;
    const extendsTo = event.shiftKey ? LEAVING_KEYS[event.key] : undefined;
    if (extendsTo && this.#extendFromBlocks(extendsTo)) return event.preventDefault();
    if (this.#isReadOnly && this.#extendFromCaret(event)) return;
    this.#editContext?.onKeyDown(event);
    this.#leaveBlocksWith(event);
  }

  /**
   * Shift with a key or a press, from blocks the browser's caret stands for from other text: it goes on from the text on
   * the side it goes to, so other blocks between aren't taken along. Returns whether there is no text on that side.
   */
  #extendFromBlocks(to: "start" | "end" | Node): boolean {
    const { selection } = this.controller;
    if (!this.mapping.isInTextNearby(selection)) return false;
    const last = this.tree.get(selection.blockIds.at(-1)!)?.dom;
    const isAfter = to instanceof Node ? !!last && (last.compareDocumentPosition(to) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 : to === "end";
    const text = this.mapping.textBeside(selection, isAfter);
    if (!text) return true;
    const point = { blockId: text.id, offset: isAfter ? 0 : blockText(text).length };
    this.setSelection({ kind: "text", anchor: point, head: point });
    this.mapping.setDOMSelection(this.controller.selection);
    return false;
  }

  /** An arrow, Home, End or a page key leaves a selection of several blocks also where the browser doesn't move for it. */
  #leaveBlocksWith(event: KeyboardEvent): void {
    const end = LEAVING_KEYS[event.key];
    if (!end || event.shiftKey || this.#isReadOnly) return;
    const leave = this.mapping.leavingBlocks(end);
    if (!leave) return;
    const finish = (): void => {
      if (this.#finishLeaving !== finish) return;
      this.#finishLeaving = null;
      if (!event.defaultPrevented && !this.isComposing && this.root.ownerDocument.activeElement === this.root) leave();
    };
    this.#finishLeaving = finish;
    // The browser moves the selection for a key before it runs a timer. A quick next key can still come before the timer.
    setTimeout(() => {
      if (this.#finishLeaving !== finish) return;
      this.readDOMSelection();
      this.showCaret();
    });
  }

  /**
   * Mod+A selects the document through the model. Chromium's own select-all collapses to a caret when an image is at
   * either end, takes placeholders for content, leaves out what a closed toggle hides, and takes the whole page when no
   * editable text has the focus.
   */
  #selectAllInModel(event: KeyboardEvent): boolean {
    if (keyNameOf(event, this.#isApple) !== normalizeKeyName("Mod-a", this.#isApple)) return false;
    if (!this.run("selectAll")) return false;
    event.preventDefault();
    this.#isSelectingAll = true;
    return true;
  }

  #hasBlocksInFocus(): boolean {
    return this.root.ownerDocument.activeElement === this.root && this.controller.selection.kind === "blocks";
  }

  /**
   * Shift+arrow from a caret in read-only text. Browsers only extend a range there, so this makes the first step
   * (a character or line, or a word with Ctrl or Alt) and the browser the ones after it.
   */
  #extendFromCaret(event: KeyboardEvent): boolean {
    const direction = ARROWS[event.key];
    const sel = this.root.ownerDocument.getSelection();
    if (!direction || !event.shiftKey || !sel?.isCollapsed || !sel.anchorNode || !this.root.contains(sel.anchorNode)) return false;
    if (direction === "up" || direction === "down") sel.modify("extend", direction === "up" ? "backward" : "forward", "line");
    else sel.modify("extend", direction, event.ctrlKey || event.altKey ? "word" : "character");
    event.preventDefault();
    return true;
  }

  takesPaste(event: Event): boolean {
    return !this.#isReadOnly && !this.isComposing && !this.#isFromCustomElement(event);
  }

  #onPaste(event: ClipboardEvent): void {
    if (!this.takesPaste(event)) return;
    event.preventDefault();
    this.#commitComposition();
    this.readDOMSelection();
    this.#paste(event.clipboardData);
  }

  /** The view writes every copy itself: only that can carry the blocks, those not drawn yet, and the same plain text whether drawn or not. */
  #onCopy(event: ClipboardEvent): void {
    if (this.isComposing || this.#isFromCustomElement(event) || !event.clipboardData) return;
    const selected = this.#selectedRange();
    if (!selected) return;
    event.preventDefault();
    this.readDOMSelection();
    this.#putCopy(selected, event.clipboardData);
  }

  /** A dragged selection carries what a copy of it would. Dragging something else (an image, a link) stays the browser's. */
  #onDragStart(event: DragEvent): void {
    if (this.isComposing || this.#isFromCustomElement(event) || !event.dataTransfer) return;
    const selected = this.#selectedRange();
    if (!selected || !(event.target instanceof Node) || event.target.nodeType !== Node.TEXT_NODE || !selected.range.intersectsNode(event.target)) return;
    // Not put in the model: a menu that follows the selection would open again, over where this is dropped.
    const selection = this.mapping.selectionFromDOM() ?? this.controller.selection;
    this.#dragged = { selection, key: Math.random().toString(36) };
    this.#putCopy(selected, event.dataTransfer, selection);
    event.dataTransfer.setData(DRAG_TYPE, this.#dragged.key);
  }

  /** Text dragged within the editor moves (or is copied, with the platform's key for it) in one step; what comes from elsewhere is pasted where it is dropped. */
  #onDrop(event: DragEvent): void {
    // A drag whose text was drawn again meanwhile ends without a dragend, so what is dropped says whether it is that text.
    const dragged = this.#dragged?.key === event.dataTransfer?.getData(DRAG_TYPE) ? this.#dragged?.selection : undefined;
    this.#dragged = null;
    if (event.defaultPrevented || this.#isReadOnly || this.isComposing || this.#isFromCustomElement(event)) return;
    if (!dragged && ![BLOCKS_TYPE, "text/html", "text/plain"].some((type) => event.dataTransfer?.getData(type))) return;
    event.preventDefault();
    this.#commitComposition();
    const to = this.#pointAt(event.clientX, event.clientY);
    if (!to) return;
    this.root.focus({ preventScroll: true });
    // Cells let go on themselves stay as they are.
    const onto = this.tree.get(to.blockId)?.dom;
    if (dragged?.kind === "blocks" && dragged.blockIds.some((id) => onto && this.tree.get(id)?.dom.contains(onto))) return this.syncDOMSelection();
    if (dragged?.kind === "text") this.run("moveContent", { anchor: dragged.anchor, head: dragged.head, to, isCopy: event.dataTransfer?.dropEffect === "copy" });
    else {
      this.setSelection({ kind: "text", anchor: to, head: to });
      this.#paste(event.dataTransfer);
    }
    this.syncDOMSelection();
  }

  /** The place in the text nearest a point of the viewport. */
  #pointAt(x: number, y: number): Point | null {
    const doc = this.root.ownerDocument as Document & { caretPositionFromPoint?(x: number, y: number): { offsetNode: Node; offset: number } | null };
    const position = doc.caretPositionFromPoint?.(x, y);
    if (position) return this.root.contains(position.offsetNode) ? this.mapping.pointFromDOM(position.offsetNode, position.offset) : null;
    const range = doc.caretRangeFromPoint?.(x, y);
    return range && this.root.contains(range.startContainer) ? this.mapping.pointFromDOM(range.startContainer, range.startOffset) : null;
  }

  /** What a copy or drag takes of the selection, and the blocks it only touches, which are left out. */
  #selectedRange(): ReturnType<typeof withoutTouchedBlocks> | null {
    const range = this.#rangeTaken();
    return range && withoutTouchedBlocks(range, this.root);
  }

  /** The DOM range an edit of the selection would take: the browser's, but as `asSelected` has it beside a closed toggle, and all of selected blocks. Null when that is nothing. */
  #rangeTaken(): Range | null {
    const blocks = this.mapping.rangeAroundSelected();
    if (blocks) return blocks;
    const sel = this.root.ownerDocument.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    const [selection, ends] = [this.mapping.selectionFromDOM(), this.mapping.textFromDOM()];
    if (selection?.kind !== "text" || !ends || sameSelection(selection, ends)) return range;
    if (isCaret(selection)) return null;
    const taken = this.drawnRangeOf(selection);
    if (!taken) return range;
    // The whole document, which can end in a divider after what is hidden.
    const isWhole = [selection.anchor, selection.head].some(({ blockId }) => this.#openToggles.hiding(this.controller.doc, blockId));
    if (isWhole && taken.compareBoundaryPoints(range.END_TO_END, range) < 0) taken.setEnd(range.endContainer, range.endOffset);
    return taken;
  }

  /**
   * Puts the selection, `range` in the DOM, in `data` as HTML, plain text and the blocks themselves. Null when it
   * can't be had as blocks, without those in `leftOut`: part of a table, or a read-only selection that runs on into the page around the editor.
   */
  #putCopy({ range, leftOut, before, breaks }: ReturnType<typeof withoutTouchedBlocks>, data: DataTransfer, selection = this.controller.selection): string | null {
    const content = breaks ? breaksIn(this.root.ownerDocument, breaks) : this.#contentOf(this.#selectedCells() ?? range, before);
    resolveAddresses(content, this.root.ownerDocument.baseURI);
    const isInside = this.root.contains(range.commonAncestorContainer);
    // Text of the page around the editor is only in the browser's own, which can leave out blocks that are off screen.
    const text = isInside ? null : this.root.ownerDocument.getSelection()!.toString();
    data.setData("text/plain", text === null || lettersIn(text) < lettersIn(shownTextOf(content)) ? plainTextOf(withMathAsTex(content)) : text);
    data.setData("text/html", htmlOf(content));
    const { doc, schema } = this.controller;
    const blocks = schema && isInside ? copiedBlocks(doc, selection, schema, leftOut.map((block) => block.getAttribute(BLOCK_ATTR)!)) : null;
    const written = blocks && writeBlocks(blocks, this.root.ownerDocument.baseURI);
    if (written) data.setData(BLOCKS_TYPE, written);
    return written;
  }

  /** The selected cells of a table, in reading order. A range around them would take the cells between them along. */
  #selectedCells(): Element[] | null {
    const { selection } = this.controller;
    if (selection.kind !== "blocks") return null;
    const cells = selection.blockIds.flatMap((id) => this.tree.get(id) ?? []);
    return cells.length > 0 && cells.every(({ block }) => isTableCellType(block.type)) ? cells.map(({ dom }) => dom) : null;
  }

  /**
   * What a DOM range covers, or some table cells, with the blocks behind its placeholders drawn outside the document and
   * without the marking of suggestions and comments, and with the attrs of blocks an app draws
   * itself.
   */
  #contentOf(source: Range | readonly Element[], before?: Element): HTMLElement {
    // Built in a document with no window, so undrawn images don't start loading and custom elements don't upgrade.
    const doc = (this.#clipboardDocument ??= this.root.ownerDocument.implementation.createHTMLDocument(""));
    const content = "commonAncestorContainer" in source ? contentOf(source, this.root, doc, before) : contentOfCells(source, this.root, doc);
    for (const placeholder of content.querySelectorAll(`[${DEFERRED_ATTR}]`)) {
      const blocks = this.tree.blocksBehindRun(placeholder.getAttribute(DEFERRED_ATTR) ?? "");
      placeholder.replaceWith(...this.tree.drawDetached(blocks, doc).childNodes);
    }
    removeReviewMarking(content);
    for (const drawn of content.querySelectorAll(this.#ownDrawnBlocks)) {
      const attrs = findBlock(this.controller.doc, drawn.getAttribute(BLOCK_ATTR) ?? "")?.attrs;
      if (attrs) drawn.setAttribute(ATTRS_ATTR, JSON.stringify(attrs));
    }
    return content;
  }

  #onCut(event: ClipboardEvent): void {
    if (this.#isReadOnly || this.isComposing || this.#isFromCustomElement(event)) return;
    const range = this.#rangeTaken();
    if (!event.clipboardData || (!range && this.root.ownerDocument.getSelection()?.isCollapsed !== false)) return;
    event.preventDefault();
    if (!range) return;
    this.readDOMSelection();
    // Content the schema doesn't know goes too, when a paste here can bring it back. Otherwise it stays, as with Backspace.
    const written = this.#putCopy({ range, leftOut: [] }, event.clipboardData);
    const removesUnknown = !!written && readBlocks(written, this.root.ownerDocument.baseURI, this.#schema) !== null;
    this.run("deleteSelection", removesUnknown ? { removesUnknown } : undefined);
  }

  /** The DOM selection, set to the browser's target range for this input if it gave one. */
  #selectTargetRange(event: InputEvent): void {
    const range = event.getTargetRanges?.()[0];
    if (!range) return;
    // What is selected is what goes: the model has read it already.
    const selected = this.root.ownerDocument.getSelection();
    const made = selected?.rangeCount && !selected.isCollapsed ? selected.getRangeAt(0) : null;
    if (made && this.controller.selection.kind === "text" && made.startContainer === range.startContainer && made.startOffset === range.startOffset && made.endContainer === range.endContainer && made.endOffset === range.endOffset) return;
    const anchor = this.mapping.pointFromDOM(range.startContainer, range.startOffset);
    const head = this.mapping.pointFromDOM(range.endContainer, range.endOffset);
    if (!anchor || !head) return;
    // A word or line delete beside a line break takes only the break: that is a plain Backspace or Delete, which knows about toggles.
    const { selection: caret } = this.controller;
    const isBreakOnly = anchor.blockId !== head.blockId && head.offset === 0 && anchor.offset === blockText(this.tree.get(anchor.blockId)!.block).length;
    if (isBreakOnly && isCaret(caret) && event.inputType.startsWith("delete")) return;
    const target = this.#openToggles.asShown(this.controller.doc, { kind: "text", anchor, head });
    // Only what a closed toggle hides is beside the caret: a word delete is a plain Backspace or Delete there.
    if (isCaret(target) && !range.collapsed) return;
    const current = this.controller.selection;
    if (current.kind === "text" && sameRange(current, target)) return;
    this.setSelection(target);
  }

  #onBeforeInput(event: InputEvent): void {
    if (this.#isReadOnly || this.#isFromCustomElement(event)) return;
    const type = event.inputType;
    if (event.isComposing) return; // The IME owns the DOM until compositionend.
    if (this.isComposing) {
      // Chromium can end a composition with a plain insertText and no compositionend (seen when the
      // document changed under it at compositionstart). That text is the composition's: commit it once.
      if ((type === "insertText" || type === "insertReplacementText") && this.#compositionBlock) {
        event.preventDefault();
        this.#composedData = event.data ?? "";
        this.isComposing = false;
        this.#commitComposition(true);
      }
      return;
    }
    if (type === "insertCompositionText" || type === "deleteCompositionText" || type === "insertFromComposition") {
      // Safari sends the committed text after compositionend; let it land, then commit from the DOM.
      if (this.#compositionBlock) return;
      event.preventDefault();
      return;
    }
    this.#commitComposition();
    event.preventDefault();
    this.readDOMSelection();
    if (!event.cancelable) this.#blocksToRestore = this.#selectionBlocks();

    if (type === "insertText" || type === "insertReplacementText" || type === "insertFromYank") {
      const text = event.data ?? event.dataTransfer?.getData("text/plain") ?? "";
      if (type !== "insertText") this.#selectTargetRange(event);
      if (text) this.insertTyped(text);
    } else if (type === "insertParagraph") {
      this.breakLine("splitBlock");
    } else if (type === "insertLineBreak") {
      this.breakLine("insertHardBreak");
    } else if (type === "deleteContentBackward") {
      this.run("deleteBackward");
    } else if (type === "deleteContentForward") {
      this.run("deleteForward");
    } else if (RANGE_DELETES.has(type)) {
      const before = this.controller.selection;
      // The browser's range for whole blocks can be in the text beside them.
      if (before.kind === "text") this.#selectTargetRange(event);
      const sel = this.controller.selection;
      if (!isCaret(sel)) isCaret(before) ? this.deleteBesideCaret(type) : this.run("deleteSelection");
      else if (type === "deleteSoftLineBackward" && before === sel && this.#selectLineBeforeWrap()) this.deleteBesideCaret(type);
      else if (before === sel) this.run(type.endsWith("Forward") ? "deleteForward" : "deleteBackward");
    } else if (type in FORMAT_MARKS) {
      this.run("toggleMark", { type: FORMAT_MARKS[type] });
    } else if (type === "historyUndo") {
      this.run("undo");
    } else if (type === "historyRedo") {
      this.run("redo");
    } else if (type === "insertFromPaste" || type === "insertFromPasteAsQuotation" || type === "insertFromDrop") {
      if (type === "insertFromDrop") this.#selectTargetRange(event);
      this.#paste(event.dataTransfer);
    }
    // Anything else (deleteByDrag, insertOrderedList, …) is cancelled: the model is the only source of change.
  }

  deleteBesideCaret(inputType: string): void {
    const isBackward = inputType.endsWith("Backward");
    // Only suggesting leaves struck text behind; a direct edit deletes it like any other text.
    if (this.controller.isActive("suggesting") && (isBackward || inputType.endsWith("Forward"))) {
      const edge = this.#pastStruckSelection(isBackward ? -1 : 1);
      if (edge) {
        this.setSelection({ kind: "text", anchor: edge, head: edge });
        if (!this.#selectToward(edge, isBackward, inputType)) {
          this.run(isBackward ? "deleteBackward" : "deleteForward");
          return;
        }
      }
    }
    const sel = this.controller.selection;
    if (!this.run("deleteSelection") || !isBackward || sel.kind !== "text" || sel.anchor.blockId !== sel.head.blockId) return;
    // While suggesting the text is still there, struck: the caret steps back over it, as with Backspace, so the next press takes the text before it.
    const start = { blockId: sel.anchor.blockId, offset: Math.min(sel.anchor.offset, sel.head.offset) };
    const after = this.controller.selection;
    if (isCaret(after) && after.head.blockId === start.blockId && after.head.offset > start.offset) this.setSelection({ kind: "text", anchor: start, head: start });
  }

  /** When all selected text of one block is struck already: the end of that struck text, going in `direction`. */
  #pastStruckSelection(direction: -1 | 1): Point | null {
    const sel = this.controller.selection;
    if (sel.kind !== "text" || sel.anchor.blockId !== sel.head.blockId) return null;
    const { blockId } = sel.anchor;
    const content = this.tree.get(blockId)?.block.content;
    if (!content) return null;
    const from = Math.min(sel.anchor.offset, sel.head.offset);
    const to = Math.max(sel.anchor.offset, sel.head.offset);
    const offset = skipDeletedText(content, direction === -1 ? to : from, direction);
    return offset < from || offset > to || offset === (direction === -1 ? from : to) ? { blockId, offset } : null;
  }

  /**
   * A delete to the start of the line while suggesting, with the caret where the text wraps and the line after it
   * struck: the browser finds nothing there. Without that line the caret would be at the end of the line above, so
   * this selects that line, with the space it wraps at. False anywhere else.
   */
  #selectLineBeforeWrap(): boolean {
    const sel = this.controller.selection;
    if (!isCaret(sel) || !this.controller.isActive("suggesting")) return false;
    const { blockId, offset } = sel.head;
    const content = this.tree.get(blockId)?.block.content ?? [];
    if (offset === 0 || skipDeletedText(content, offset, 1) === offset || contentText(content)[offset - 1] !== " ") return false;
    const beforeSpace = { blockId, offset: offset - 1 };
    this.setSelection({ kind: "text", anchor: beforeSpace, head: beforeSpace });
    const isFound = this.#selectToward(beforeSpace, true, "deleteSoftLineBackward");
    const { selection } = this.controller;
    this.setSelection(isFound && selection.kind === "text" ? { kind: "text", anchor: sel.head, head: selection.head } : sel);
    return isFound;
  }

  /** Selects what the browser would delete from the caret at `edge` for a word or line delete, in that block. False when there is nothing. */
  #selectToward(edge: Point, isBackward: boolean, inputType: string): boolean {
    const length = contentLength(this.tree.get(edge.blockId)?.block.content ?? []);
    const dom = this.root.ownerDocument.getSelection();
    if (edge.offset === (isBackward ? 0 : length) || !dom) return false;
    dom.modify("extend", isBackward ? "backward" : "forward", inputType.includes("Word") ? "word" : inputType.includes("SoftLine") ? "lineboundary" : "paragraphboundary");
    const reached = this.mapping.selectionFromDOM();
    if (reached?.kind !== "text") return false;
    // Never past the block: a word may be sought in the next one.
    const head = reached.head.blockId === edge.blockId ? reached.head : { blockId: edge.blockId, offset: isBackward ? 0 : length };
    this.setSelection({ kind: "text", anchor: edge, head });
    return head.offset !== edge.offset;
  }

  #selectionBlocks(): Set<BlockId> {
    const sel = this.controller.selection;
    return new Set(sel.kind === "text" ? [sel.anchor.blockId, sel.head.blockId] : sel.blockIds);
  }

  #onInput(_event: InputEvent): void {
    if (this.isComposing) {
      // The browser wrote the text itself, so nothing was drawn.
      if (this.#compositionBlock) this.#codeColors.refresh([this.#compositionBlock]);
      this.showCaret();
      return;
    }
    if (this.#blocksToRestore) {
      // The browser changed the DOM although we cancelled; put back what the model says.
      const force = this.#blocksToRestore;
      this.#blocksToRestore = null;
      this.render(force);
      this.syncDOMSelection();
    }
  }

  #onCompositionStart(): void {
    if (this.isComposing && this.#compositionBlock) {
      // Chromium restarted the composition (no compositionend): it finished the text so far as plain
      // text, but the IME's composition goes on and its final text replaces it. Keep one composition.
      this.#compositionRestarted = true;
      return;
    }
    this.#commitComposition();
    this.#compositionBlock = this.prepareComposition();
    this.beginComposition(this.#compositionBlock);
  }

  prepareComposition(): BlockId | null {
    this.readDOMSelection();
    const sel = this.controller.selection;
    const isCaret = sel.kind === "text" && sel.anchor.blockId === sel.head.blockId && sel.anchor.offset === sel.head.offset;
    // Like typing a key: a text range is deleted, and selected blocks (an image, a rule) are
    // replaced by an empty paragraph in their place, which the composition fills. Changing the DOM
    // here makes Chromium restart the composition; #onCompositionStart handles that restart.
    if (sel.kind === "blocks") this.run("replaceSelectedBlocks");
    else if (!isCaret) this.run("deleteSelection");
    // The IME writes where the DOM selection is.
    this.syncDOMSelection(true);
    const after = this.controller.selection;
    if (after.kind !== "text" || this.tree.get(after.head.blockId)?.kind !== "text") return null;
    return after.head.blockId;
  }

  beginComposition(blockId: BlockId | null): void {
    this.#transactionsDuringComposition = [];
    this.#compositionRestarted = false;
    this.#composingIn = blockId;
    this.#composingNeighbours = {};
    this.#noteComposingNeighbours();
    this.isComposing = true;
  }

  /**
   * Remembers the text blocks around the one composed in while it is still rendered: a preview
   * re-render (EditContext) drops it once someone removes it, and the commit puts the text next to it.
   */
  #noteComposingNeighbours(): void {
    const id = this.#composingIn;
    if (id && this.tree.get(id)) this.#composingNeighbours = this.mapping.textBlockNeighbours(id);
  }

  #onCompositionEnd(event: CompositionEvent): void {
    if (!this.isComposing) return; // Already committed (Chromium can commit before compositionend).
    if (!this.#compositionBlock) {
      this.endCompositionWithoutCaret(event.data ?? "");
      return;
    }
    this.#composedData = event.data ?? "";
    this.isComposing = false;
    // Some browsers (Safari) insert the final text after compositionend; commit once that has landed.
    clearTimeout(this.#commitTimer);
    this.#commitTimer = setTimeout(() => this.#commitComposition(), 0);
  }

  /** Turns what the IME left in the DOM into one edit, then re-renders the block from the model. */
  #commitComposition(isEndedByInsertText = false): void {
    const blockId = this.#compositionBlock;
    if (!blockId) return;
    clearTimeout(this.#commitTimer);
    this.#compositionBlock = null;
    const entry = this.tree.get(blockId);
    if (!entry || entry.kind !== "text") return this.commitComposed(blockId, null);
    const domSel = this.root.ownerDocument.getSelection();
    const caret =
      domSel?.focusNode && entry.contentDOM.contains(domSel.focusNode)
        ? offsetInBlock(entry.contentDOM, domSel.focusNode, domSel.focusOffset)
        : undefined;
    // Rendering is held back while composing, so the rendered block is still the one composed against.
    const change = diffText(blockText(entry.block), textFromDOM(entry.contentDOM), caret);
    const data = this.#composedData;
    this.#composedData = "";
    const isDataFinal = isEndedByInsertText || this.#compositionRestarted;
    this.#compositionRestarted = false;
    // Text was composed but not into the block: the browser placed it elsewhere (e.g. where a block
    // selection was before we replaced it). Rebuild the DOM and insert it at the caret.
    if (!change && data) return this.endCompositionWithoutCaret(data);
    // An insertText that ends the composition says what was committed, and the DOM may lag behind it;
    // after a restart the DOM also holds the text Chromium finished early. The IME's text is the truth.
    const final = isDataFinal && change && change.text !== data ? { ...change, text: data } : change;
    this.commitComposed(blockId, final && (final.text || final.from !== final.to) ? final : null);
  }

  endCompositionWithoutCaret(text: string): void {
    this.#transactionsDuringComposition = [];
    this.#composingIn = null;
    this.isComposing = false;
    // The IME wrote wherever the browser put it: rebuild everything from the model.
    this.tree.reset();
    this.render();
    if (text && this.controller.selection.kind === "text") this.run("insertText", { text });
    this.syncDOMSelection();
    this.#pasteLoaded();
  }

  commitComposed(blockId: BlockId, change: TextChange | null): void {
    const ops = this.#transactionsDuringComposition.flatMap((t) => t.ops);
    this.#transactionsDuringComposition = [];
    this.isComposing = false;
    // The block's neighbours as last rendered (EditContext may have re-rendered it away already).
    this.#noteComposingNeighbours();
    const neighbours = this.#composingIn === blockId ? this.#composingNeighbours : this.mapping.textBlockNeighbours(blockId);
    this.#composingIn = null;
    this.#composingNeighbours = {};
    this.render();
    const target = change && this.#composedTarget({ blockId, from: change.from, to: change.to }, ops, neighbours);
    if (change && target) this.replaceInBlock(target.blockId, { from: target.from, to: target.to, text: change.text });
    this.render(new Set(target ? [blockId, target.blockId] : [blockId]));
    this.syncDOMSelection();
    this.#pasteLoaded();
  }

  mapDuringComposition(range: CompositionRange): CompositionRange | null {
    return mapCompositionRange(range, this.#transactionsDuringComposition.flatMap((t) => t.ops));
  }

  /** Where composed text goes now: mapped through the ops applied meanwhile, else at the caret. */
  #composedTarget(
    range: CompositionRange,
    ops: readonly Operation[],
    neighbours: { before?: BlockId; after?: BlockId },
  ): CompositionRange | null {
    const mapped = mapCompositionRange(range, ops);
    const entry = mapped && this.tree.get(mapped.blockId);
    if (mapped && entry?.kind === "text") {
      const length = blockText(entry.block).length;
      return { blockId: mapped.blockId, from: Math.min(mapped.from, length), to: Math.min(mapped.to, length) };
    }
    // The block went away (removed, or merged without a known join point). Keep the text: at the
    // caret if the controller mapped it somewhere live, else next to where the block was.
    const sel = this.controller.selection;
    if (sel.kind === "text" && this.tree.get(sel.head.blockId)?.kind === "text") {
      return { blockId: sel.head.blockId, from: sel.head.offset, to: sel.head.offset };
    }
    const after = neighbours.after ? this.tree.get(neighbours.after) : undefined;
    if (after?.kind === "text") return { blockId: after.block.id, from: 0, to: 0 };
    const before = neighbours.before ? this.tree.get(neighbours.before) : undefined;
    if (before?.kind === "text") {
      const end = blockText(before.block).length;
      return { blockId: before.block.id, from: end, to: end };
    }
    return null;
  }

  rectOfSelection(): DOMRect | null {
    const rect = this.rectOf(this.controller.selection);
    return rect ? new DOMRect(rect.x, rect.y, rect.width, rect.height) : null;
  }
}

function sameRange(a: Selection & { kind: "text" }, b: Selection & { kind: "text" }): boolean {
  const same = (p: Point, q: Point) => p.blockId === q.blockId && p.offset === q.offset;
  return (same(a.anchor, b.anchor) && same(a.head, b.head)) || (same(a.anchor, b.head) && same(a.head, b.anchor));
}

function toRect(r: DOMRect): Rect {
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

function union(rects: DOMRect[]): Rect {
  const left = Math.min(...rects.map((r) => r.left));
  const top = Math.min(...rects.map((r) => r.top));
  const right = Math.max(...rects.map((r) => r.right));
  const bottom = Math.max(...rects.map((r) => r.bottom));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Marks a drag as text of the editor it started in. */
const DRAG_TYPE = "application/x-molat-drag";

/** Elements that act on a click themselves. */
const CONTROLS = "a[href], button, input, select, textarea, iframe, summary, [contenteditable=''], [contenteditable='true'], [tabindex]";

/**
 * Attributes a custom block's element can put on its own parts. `data-molat-own-press`: a press here
 * belongs to the element (text to select, a drag). `data-molat-selects-block`: the part takes focus
 * (it has a tabindex) but a press on it still selects the block, like a press on the block's gutter.
 */
const OWN_PRESS = "data-molat-own-press";
const SELECTS_BLOCK = "data-molat-selects-block";

/** Whether the event path reaches a control before it reaches `host` (the custom block's element). */
function hasControlBefore(path: readonly EventTarget[], host: Element): boolean {
  for (const target of path) {
    if (target === host) return false;
    if (!(target instanceof Element)) continue;
    if (target.hasAttribute(OWN_PRESS)) return true;
    if (target.matches(CONTROLS) && !target.hasAttribute(SELECTS_BLOCK)) return true;
  }
  return false;
}

/** Blocks without text of their own that arrows stop at. */
const arrowStops: ReadonlySet<string> = new Set(["image", "table_of_contents", MATH_BLOCK, ...Object.keys(mediaTypes)]);

const isBefore = (a: Node | undefined, b: Node | undefined): boolean => !!a && !!b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

/** The innermost block right after `id` in reading order, or right before it. */
function blockBeside(doc: Doc, id: BlockId, isForward: boolean): Block | undefined {
  for (let current: BlockId | null = id; current !== null; ) {
    const place = findPlace(doc, current);
    if (!place) return undefined;
    const siblings = place.parentId === null ? doc.blocks : findBlock(doc, place.parentId)?.children;
    let beside = siblings?.[place.index + (isForward ? 1 : -1)];
    while (beside?.children?.length) beside = beside.children.at(isForward ? 0 : -1);
    if (beside) return beside;
    current = place.parentId;
  }
  return undefined;
}
