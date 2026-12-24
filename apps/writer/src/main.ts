// Molat Writer: an agent drafts with you, rewrites on request, and checks the document with suggestions.
import "@molat/elements";
import "@molat/elements/styles.css";
import type { MolatBlockMenu, MolatEditor, MolatFindBar, MolatLinkPopover, MolatMathPopover, MolatSlashMenu, MolatStreamStatus, MolatSuggestionCard, MolatSuggestionsPanel, MolatTableMenu, MolatToolbar } from "@molat/elements";
import { blockHash, contentText, createBlockId, createEditor, findBlock, textBlocks } from "@molat/engine";
import type { Actor, Block, BlockId, Doc, Editor, Point, Result } from "@molat/engine";
import { startStreamSession, toMarkdown, type StreamPlace, type StreamSession } from "@molat/format";
import type { InputMode } from "@molat/view";
import { caretAfter, endOfBlock } from "./agent-caret.ts";
import { agentWordsAfterConversion, createAgentText } from "./agent-text.ts";
import { mountActionMenu } from "./action-menu.ts";
import { blocksToConvert, maxConversionChars, readConvertedBlock, suggestConversion, type ConvertedType } from "./block-conversion.ts";
import { maxDocumentFileBytes, readOpenedDocument } from "./opened-document.ts";
import { createMemoryBackend } from "@molat/backend/memory";
import { applyCheckEdits, checkLimits, kindLabels, parseCheckResult } from "./check-result.ts";
import { startSuggestedReplacement, takeOutReplacement } from "./replace-stream.ts";
import { openKeptDraft, type SuggestionNote } from "./kept-draft.ts";
import { truncateUnits } from "./plain-text.ts";
import { learnSkill } from "./brand-voice.ts";
import { messageForFailure } from "./run-message.ts";
import { createSkillShelf } from "./skill-shelf.ts";
import { mountSkillPicker } from "./skill-picker.ts";
import type { Skill } from "./skill.ts";
import { createStubModel } from "./stub-model.ts";
import { collectAnswer, createProviderModel, providerChoices, tones, type ProviderChoice, type WriterCommand, type Tone, type WriterModel, type WriterTask } from "./writer-model.ts";

declare global {
  interface Window {
    /** The editor and what happened to it, for e2e tests and poking in the console. */
    molatWriter: {
      controller: Editor;
      /** Who made each change to the document or the selection, in order. */
      changes: { readonly actor: Actor; readonly docChanged: boolean }[];
      /** Whether the agent is working (drafting, rewriting or checking). */
      isBusy(): boolean;
      /** Replaces the model for later runs (a test's model); null goes back to the normal choice. */
      useModel(model: WriterModel | null): void;
      /** The skills installed for the document and which are on. */
      skills: ReturnType<typeof createSkillShelf>;
    };
  }
}

const you: Actor = { kind: "user", id: "you" };
const documentId = "molat-writer";
const params = new URLSearchParams(location.search);
const input = (params.get("input") as InputMode | null) ?? "auto";
const tryItBrief = "A launch post for the offline-sync feature, 600 words, for developers";
/** Reads on the light and on the dark page. */
const agentColor = "#7c3aed";
/** The most Markdown one check sends to a model. */
const MAX_CHECK_MARKDOWN = 100_000;

const starterDoc = (titleId: BlockId, notesId: BlockId): Doc => ({
  blocks: [
    { id: titleId, type: "heading", attrs: { level: 1 }, content: [{ text: "Launch post: offline sync" }] },
    { id: notesId, type: "paragraph", content: [{ text: "My notes:" }] },
  ],
});

const kept = await openKeptDraft(documentId, starterDoc("title", "notes"));
const editor = createEditor({ doc: kept.doc, actor: you });
kept.follow(editor);
const element = document.getElementById("editor") as MolatEditor;
element.viewOptions = { actor: you, input };
element.controller = editor;

const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
byId<MolatToolbar>("toolbar").controller = editor;
byId<MolatFindBar>("find-bar").controller = editor;
byId<MolatLinkPopover>("links").controller = editor;
byId<MolatTableMenu>("table-menu").controller = editor;
byId<MolatSlashMenu>("slash-menu").controller = editor;
byId<MolatBlockMenu>("block-menu").controller = editor;
byId<MolatMathPopover>("math-popover").controller = editor;
const panel = byId<MolatSuggestionsPanel>("panel");
panel.controller = editor;
// A press on the panel leaves the focus where it was. When that was nowhere, undo should work right after accepting.
panel.addEventListener("click", () => {
  if (document.activeElement === document.body) element.view?.focus();
});
const streamStatus = byId<MolatStreamStatus>("stream-status");
streamStatus.controller = editor;
const briefField = byId<HTMLTextAreaElement>("brief");
const outlineField = byId<HTMLTextAreaElement>("outline");
const statusLine = byId("status");
const cancelButton = byId<HTMLButtonElement>("cancel");

// What a suggestion carries beside the document (its kind, reason and other wordings) lives in the memory backend.
const store = createMemoryBackend().backend({ actor: you }).suggestionDetails!;
const card = byId<MolatSuggestionCard>("card");
card.controller = editor;
card.details = (id) => store.get(documentId, id);

/** Gives the panel the stored kinds, for "accept all grammar fixes". */
async function showKinds(): Promise<void> {
  const stored = await store.list(documentId);
  panel.kinds = new Map(stored.flatMap(({ suggestion, kind }) => (kind === undefined ? [] : [[suggestion, kind] as const])));
}

/** What the store keeps of a note: the kind as the person reads it. */
const detailsOf = ({ kind, ...details }: SuggestionNote) => ({ ...details, ...(kind ? { kind: kindLabels[kind] } : {}) });
/** Saves what a suggestion carries, for its card now and after a reload. */
async function saveNote(suggestion: string, note: SuggestionNote): Promise<void> {
  await store.put(documentId, suggestion, detailsOf(note));
  kept.keepNote(suggestion, note);
}
/** Shows kept notes on their suggestions' cards and in the list of kinds. */
async function showNotes(notes: Iterable<readonly [string, SuggestionNote]>): Promise<void> {
  // One note the store refuses must not keep the others from showing.
  await Promise.allSettled([...notes].map(([suggestion, note]) => store.put(documentId, suggestion, detailsOf(note))));
  await showKinds();
}
void showNotes(kept.notes);
kept.onNoteFromOtherTab((suggestion, note) => void showNotes([[suggestion, note]]));

const changes: Window["molatWriter"]["changes"] = [];
editor.subscribe((change) => {
  if (changes.length < 10_000) changes.push({ actor: change.actor, docChanged: change.docChanged });
});

// ---- What the agent wrote, and where it is.

const agentText = createAgentText();
for (const [blockId, ranges] of kept.agentText()) agentText.set(blockId, ranges);
kept.onAgentTextFromOtherTab(agentText.set);
/** The agent at work: its caret shows in the text like another person's. */
let writer: Actor | null = null;
function showAgentCaret(caret: Point | null): void {
  element.peers = writer ? [{ peerId: "agent", name: `Molat Writer (${writer.model})`, color: agentColor, caret }] : [];
}
editor.subscribe((change) => {
  if (!change.docChanged) return;
  const changed = agentText.follow(change);
  // The other tab keeps what it changed.
  if (!change.isRemote) for (const blockId of changed) kept.keepAgentText(blockId, agentText.in(blockId));
  // Between its own edits the caret stays on its words: the editor moves it along with everyone else's.
  const caret = writer && change.actor.runId === writer.runId ? caretAfter(change.transaction.ops) : null;
  if (caret) showAgentCaret(caret);
});

// ---- The model. The key is only in this variable: never stored, never logged.

let apiKey = "";
const keyField = byId<HTMLInputElement>("key");
const providerField = byId<HTMLSelectElement>("provider");
const modelField = byId<HTMLInputElement>("model-name");
const badge = byId("model-badge");

function stubDelay(): number {
  const delay = Number(params.get("stubDelay"));
  return Number.isFinite(delay) && params.has("stubDelay") ? delay : 25;
}

/** A model a test put in place with `useModel`. */
let testModel: WriterModel | null = null;

function chooseModel(isDemoOnly = false): WriterModel {
  if (testModel) return testModel;
  if (isDemoOnly || params.get("model") === "stub" || apiKey === "") return createStubModel({ pieceDelayMs: stubDelay() });
  return createProviderModel(providerField.value as ProviderChoice, apiKey, modelField.value.trim());
}

function drawBadge(): void {
  badge.textContent = apiKey === "" || params.get("model") === "stub" ? "Demo model" : `${providerField.value} (your key)`;
}

for (const choice of providerChoices) providerField.append(new Option(choice, choice));
byId<HTMLFormElement>("key-form").addEventListener("submit", (event) => {
  event.preventDefault();
  apiKey = keyField.value.trim();
  keyField.value = "";
  byId("key-state").textContent = apiKey === "" ? "No key: the demo model answers." : "Key set for this tab. It is kept in memory only.";
  drawBadge();
});
byId("key-remove").addEventListener("click", () => {
  apiKey = "";
  keyField.value = "";
  byId("key-state").textContent = "No key: the demo model answers.";
  drawBadge();
});
drawBadge();

// ---- One agent run at a time.

interface ActiveRun {
  cancel(): void;
  /** Whether `<molat-stream-status>` shows this run, with its own Cancel. */
  readonly usesStatus: boolean;
}
let active: ActiveRun | null = null;
/** Whether another document took the place of the one the run was writing in: the status line is about that, not about the run. */
let isDocumentReplaced = false;
const agentButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-agent]")];

const skills = createSkillShelf();
skills.restore(kept.skills());
let isFollowingOtherTab = false;
skills.subscribe(() => {
  if (!isFollowingOtherTab) kept.keepSkills(skills.installed().map((skill) => ({ skill, isOn: skills.isActive(skill.id) })));
});
kept.onSkillsFromOtherTab(() => {
  isFollowingOtherTab = true;
  skills.restore(kept.skills());
  isFollowingOtherTab = false;
});
mountSkillPicker(skills, { learn: (sample, signal) => learnSkill(chooseModel(), sample, signal) });
/** " Skills on: A, B." while skills are on, else nothing. */
const skillNote = (on: readonly Skill[]): string => (on.length === 0 ? "" : ` Skills on: ${on.map((skill) => skill.name).join(", ")}.`);
const removePartialButton = byId<HTMLButtonElement>("remove-partial");
/** The session of a draft or continue that failed partway, whose text is still in the document. */
let partialSession: StreamSession | null = null;

function say(text: string): void {
  statusLine.textContent = text;
}

// The toolbar has more rows in a narrow window. What scrolls into view stops below it.
const toolbar = byId("toolbar");
const toolbarHeight = (): number => toolbar.firstElementChild?.getBoundingClientRect().height ?? 0;
new ResizeObserver(() => document.documentElement.style.setProperty("--toolbar-height", `${toolbarHeight()}px`)).observe(toolbar.parentElement!);

/** Scrolls to a place in the text that is off screen: on a phone, the buttons and the text they write in don't fit together. */
function bringIntoView(place: Point): void {
  const at = element.view?.rectOf({ kind: "text", anchor: place, head: place });
  if (!at) return;
  // Less than the window while a keyboard is up.
  const seen = window.visualViewport ?? { offsetTop: 0, height: window.innerHeight };
  const y = at.y - seen.offsetTop;
  if (y < toolbarHeight() || y > seen.height * 0.75) window.scrollBy({ top: y - seen.height / 3, behavior: "instant" });
}

/** Whether the person is still where they are now: not in a field outside the text since, and they haven't scrolled. */
function watchForLeaving(): () => boolean {
  const buttonsTop = (): number => byId("cmd-rewrite").getBoundingClientRect().top;
  const [scroll, top] = [window.scrollY, buttonsTop()];
  // Text growing above the window changes one of the two, a person's scroll both.
  const hasScrolled = (): boolean => Math.abs(window.scrollY - scroll) > 1 && Math.abs(buttonsTop() - top) > 1;
  return () => !hasScrolled() && !document.activeElement?.matches("input, textarea");
}

/** `place` is where the agent starts writing, when it writes in the text. */
function begin(label: string, run: ActiveRun, by: Actor, place: Point | null = null): void {
  active = run;
  writer = by;
  showAgentCaret(place);
  partialSession = null;
  removePartialButton.hidden = true;
  // The buttons stay enabled (a disabled button drops keyboard focus); a press while the agent works does nothing.
  for (const button of agentButtons) button.setAttribute("aria-busy", "true");
  cancelButton.hidden = run.usesStatus;
  say(label);
}

function end(message: string): void {
  active = null;
  writer = null;
  showAgentCaret(null);
  streamStatus.session = null;
  for (const button of agentButtons) button.removeAttribute("aria-busy");
  // Cancel hides itself when the run ends: focus goes back to the text instead of the page.
  if (document.activeElement === cancelButton) element.view?.focus();
  cancelButton.hidden = true;
  if (!isDocumentReplaced) say(message);
  isDocumentReplaced = false;
}

cancelButton.addEventListener("click", () => active?.cancel());
removePartialButton.addEventListener("click", () => {
  const session = partialSession;
  partialSession = null;
  removePartialButton.hidden = true;
  if (!session) return;
  const removed = session.cancel();
  // The button hides itself: focus goes back to the text.
  element.view?.focus();
  say(!removed.ok ? removed.error.message : session.keptBlockIds.length > 0 ? "Removed what the agent wrote, except what you changed." : "Removed what the agent wrote.");
});
document.addEventListener("keydown", (event) => {
  // An Escape that a menu used, or that closes the skills popover, is already used.
  if (event.key === "Escape" && !event.defaultPrevented && !byId("skills-popover").matches(":popover-open") && active && !active.usesStatus) {
    event.preventDefault();
    active.cancel();
  }
});
// A press on these buttons keeps the caret and the selection where they are.
for (const button of document.querySelectorAll("button")) button.addEventListener("mousedown", (event) => event.preventDefault());

/** Follows a run from now on. Call the result when its suggestions are finished: one undo of the person takes them all, unless someone edited meanwhile. */
function undoableFrom(actor: Actor): () => void {
  const since = editor.state.history.length;
  return () => void editor.adoptSteps(actor, since);
}

function agentActor(model: WriterModel): Actor {
  return { kind: "agent", id: "molat-writer", model: model.name, runId: `run-${createBlockId()}` };
}

// ---- Draft from a brief or an outline, and continue or expand: whole blocks streamed into the document.

/** The end of the block the agent's text goes after. */
function placeToStart(at: StreamPlace): Point | null {
  if (at === "caret") return null;
  const block = findBlock(editor.doc, at.after);
  return block ? endOfBlock(block) : null;
}

/** A cancelled answer leaves the paragraphs the person changed, with their words in them. */
const cancelledMessage = (session: StreamSession): string => (session.keptBlockIds.length > 0 ? "Cancelled. What you changed in the agent's text is still here." : "Cancelled.");

async function streamBlocks(label: string, task: Exclude<WriterTask, { kind: "learn" }>, at: StreamPlace, mode: "direct" | "suggested", model: WriterModel = chooseModel()): Promise<void> {
  const actor = agentActor(model);
  const on = skills.active();
  const isFinished = undoableFrom(actor);
  const started = startStreamSession({ controller: editor, schema: editor.schema.spec, at, ...(mode === "direct" ? { actor } : { asSuggestion: { author: actor } }) });
  if (!started.ok) return say(started.error.message);
  const session = started.value;
  const abort = new AbortController();
  streamStatus.session = session;
  // Cancel from the status element ends the model's stream too.
  const stopWatching = session.subscribe(() => {
    if (session.state === "cancelled") abort.abort();
  });
  const place = placeToStart(at);
  begin(`${label}${skillNote(on)}`, { cancel: () => void session.cancel(), usesStatus: true }, actor, place);
  if (place) bringIntoView(place);
  let message = "";
  try {
    const result = await session.consume(model.run({ ...task, skills: on }, abort.signal), abort.signal);
    if (session.state === "cancelled" || abort.signal.aborted) message = cancelledMessage(session);
    else if (result.ok) {
      if (mode === "suggested") isFinished();
      message = `${mode === "direct" ? "Done." : "Suggested. Accept or reject it in the panel."}${skillNote(on)}`;
    } else {
      message = result.error.message;
      // What arrived before the failure is still in the document: offer to take it out.
      if (session.blockIds.length > 0) {
        partialSession = session;
        message += " What the agent wrote so far is still in the document.";
      }
    }
  } catch (error) {
    message = session.state === "cancelled" ? cancelledMessage(session) : messageForFailure(error, abort.signal.aborted);
  } finally {
    stopWatching();
    end(message);
    removePartialButton.hidden = partialSession === null;
  }
}

type Start = "brief" | "outline" | "document";
const startChoices = [...document.querySelectorAll<HTMLInputElement>('input[name="start-from"]')];
const chosenStart = (): Start => (startChoices.find((choice) => choice.checked)?.value ?? "brief") as Start;
function showStart(): void {
  for (const part of document.querySelectorAll<HTMLElement>("[data-start]")) part.hidden = !part.dataset.start!.split(" ").includes(chosenStart());
}
for (const choice of startChoices) choice.addEventListener("change", showStart);
// The browser may bring back an earlier choice after a reload.
showStart();

function draft(): void {
  if (active) return;
  const isOutline = chosenStart() === "outline";
  const text = (isOutline ? outlineField : briefField).value.trim();
  if (text === "") return say(isOutline ? "Write an outline first." : "Write a brief first.");
  const first = editor.doc.blocks[0];
  void streamBlocks("Drafting…", isOutline ? { kind: "outline", outline: text } : { kind: "draft", brief: text }, first ? { after: first.id } : "caret", "direct");
}

// ---- Commands on the selection or the block with the caret.

interface CommandTarget {
  readonly blockId: BlockId;
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

/** The words the person means: the selected words in one block, else the whole block the caret is in. */
function commandTarget(): CommandTarget | null {
  const selection = editor.selection;
  let blockId: BlockId | undefined;
  let range: { from: number; to: number } | null = null;
  if (selection.kind === "text") {
    blockId = selection.head.blockId;
    if (selection.anchor.blockId === blockId && selection.anchor.offset !== selection.head.offset) {
      range = { from: Math.min(selection.anchor.offset, selection.head.offset), to: Math.max(selection.anchor.offset, selection.head.offset) };
    }
  } else blockId = selection.blockIds[0];
  const block = blockId === undefined ? undefined : findBlock(editor.doc, blockId);
  if (!block?.content) return null;
  const full = contentText(block.content);
  const { from, to } = range ?? { from: 0, to: full.length };
  const text = full.slice(from, to);
  return text.trim() === "" ? null : { blockId: block.id, from, to, text };
}

function targetOrSay(): CommandTarget | null {
  const target = commandTarget();
  if (!target) say("Put the caret in a paragraph with text, or select some words.");
  return target;
}

async function runCommand(command: WriterCommand): Promise<void> {
  if (active) return;
  const target = targetOrSay();
  if (!target) return;
  const task = { kind: "command", command, text: target.text } as const;
  if (command === "continue") return streamBlocks("Continuing…", task, { after: target.blockId }, "direct");
  if (command === "expand") return streamBlocks("Expanding…", task, { after: target.blockId }, "suggested");
  return command === "rewrite" ? replaceWords(target, task, "Rewriting…", "Rewrite") : replaceWords(target, task, "Shortening…", "Shorter");
}

async function changeTone(tone: Tone): Promise<void> {
  if (active) return;
  const target = targetOrSay();
  if (target) return replaceWords(target, { kind: "tone", tone, text: target.text }, "Changing the tone…", `A more ${tone} tone`);
}

/** The note on a suggestion the person asked for. */
const askedFor = (what: string, on: readonly Skill[]): SuggestionNote => ({ reason: `${what}: you asked for this.`, alternatives: [], ...(on.length > 0 ? { skill: truncateUnits(on.map((skill) => skill.name).join(", "), 128) } : {}) });

/** Suggests what the model answers in place of the target's words, as it arrives. */
async function replaceWords(target: CommandTarget, task: Extract<WriterTask, { kind: "command" | "tone" }>, label: string, what: string): Promise<void> {
  const model = chooseModel();
  const actor = agentActor(model);
  const on = skills.active();
  const isFinished = undoableFrom(actor);
  const started = startSuggestedReplacement(editor, target, actor);
  if (!started.ok) return say(started.error.message);
  const replacement = started.value;
  const isWritten = kept.startWriting(replacement.suggestion);
  const isStillHere = watchForLeaving();
  const abort = new AbortController();
  begin(`${label}${skillNote(on)}`, { cancel: () => (abort.abort(), void replacement.cancel()), usesStatus: false }, actor, { blockId: target.blockId, offset: target.to });
  let message = "";
  try {
    for await (const piece of model.run({ ...task, skills: on }, abort.signal)) {
      if (abort.signal.aborted) break;
      const pushed = replacement.push(piece);
      if (!pushed.ok) {
        replacement.cancel();
        message = pushed.error.message;
        break;
      }
    }
    if (abort.signal.aborted) message = "Cancelled.";
    else if (message === "") {
      const finished = replacement.finish();
      if (finished.ok) {
        isFinished();
        await saveNote(replacement.suggestion, askedFor(what, on)).catch(() => undefined);
        message = "Suggested. Accept or reject it on the card.";
        // Only now: Cancel is by the buttons. The card shows only while the caret is still in that text.
        const { selection } = editor;
        if (selection.kind === "text" && selection.head.blockId === target.blockId && isStillHere()) bringIntoView(selection.head);
      } else message = finished.error.message;
    }
  } catch (error) {
    replacement.cancel();
    message = messageForFailure(error, abort.signal.aborted);
  } finally {
    isWritten();
    end(message);
  }
}

/** Suggests a list or a table in place of the blocks the selection is in, once the whole answer is there: half a table reads as nothing. */
/** The words of a new list or table that were in the blocks it stands for are still whose they were. */
function creditConversion(from: readonly BlockId[], suggestion: string): void {
  const made = editor.doc.blocks.filter((block) => block.suggestion?.kind === "insert" && block.suggestion.suggestion === suggestion);
  const source = from.flatMap((id) => findBlock(editor.doc, id) ?? []);
  for (const [blockId, ranges] of agentWordsAfterConversion(source, made, agentText.in)) {
    agentText.set(blockId, ranges);
    kept.keepAgentText(blockId, ranges);
  }
}

async function turnInto(to: ConvertedType): Promise<void> {
  if (active) return;
  const target = blocksToConvert(editor.doc, editor.selection, to);
  if (!target.ok) return say(target.error.message);
  const model = chooseModel();
  const actor = agentActor(model);
  const on = skills.active();
  const abort = new AbortController();
  begin(`Turning it into a ${to}…${skillNote(on)}`, { cancel: () => abort.abort(), usesStatus: false }, actor, placeToStart({ after: target.value.blockIds.at(-1)! }));
  let message = "";
  try {
    const answer = await collectAnswer(model.run({ kind: "convert", to, markdown: target.value.markdown, skills: on }, abort.signal), maxConversionChars);
    if (abort.signal.aborted) message = "Cancelled.";
    else {
      const block = readConvertedBlock(answer, to, editor.schema.spec);
      const isFinished = undoableFrom(actor);
      const suggested = block.ok ? suggestConversion(editor, target.value, block.value, actor) : block;
      if (suggested.ok) isFinished();
      if (suggested.ok) creditConversion(target.value.blockIds, suggested.value);
      if (suggested.ok) await saveNote(suggested.value, askedFor(to === "list" ? "A list" : "A table", on)).catch(() => undefined);
      message = suggested.ok ? "Suggested. Accept or reject it in the panel." : suggested.error.message;
    }
  } catch (error) {
    message = messageForFailure(error, abort.signal.aborted);
  } finally {
    end(message);
  }
}

// ---- Check: a review pass over the document, the selection or what the agent wrote, applied as suggestions.

type CheckScope = "document" | "selection" | "agent";
const scopeNames: Record<CheckScope, string> = { document: "the document", selection: "the selection", agent: "what the agent wrote" };

/** The text blocks the selection covers; none when it is only a caret. */
function selectedTextBlocks(): readonly Block[] {
  const selection = editor.selection;
  if (selection.kind !== "text") return [];
  const { anchor, head } = selection;
  if (anchor.blockId === head.blockId) {
    const only = anchor.offset === head.offset ? undefined : findBlock(editor.doc, head.blockId);
    return only?.content ? [only] : [];
  }
  const all = [...textBlocks(editor.doc)];
  const first = all.findIndex((block) => block.id === anchor.blockId);
  const last = all.findIndex((block) => block.id === head.blockId);
  return first === -1 || last === -1 ? [] : all.slice(Math.min(first, last), Math.max(first, last) + 1);
}

/** The text blocks with words of the agent in them. */
function agentTextBlocks(): readonly Block[] {
  return [...textBlocks(editor.doc)].filter((block) => {
    const text = contentText(block.content!);
    return agentText.in(block.id).some(({ from, to }) => text.slice(from, to).trim() !== "");
  });
}

async function runCheck(asked?: CheckScope): Promise<void> {
  if (active) return;
  const selected = selectedTextBlocks();
  const scope = asked ?? (selected.length > 0 ? "selection" : "document");
  const blocks = scope === "document" ? [...textBlocks(editor.doc)] : scope === "selection" ? selected : agentTextBlocks();
  if (blocks.length === 0 && scope !== "document") return say(scope === "agent" ? "The agent has not written anything here yet." : "Select some text first.");
  const shown = new Map<BlockId, string>(blocks.map((block) => [block.id, blockHash(block)]));
  const checked = blocks.filter((block) => contentText(block.content!).trim() !== "");
  if (checked.length === 0) return say("There is nothing to check yet.");
  // Whole document: the Markdown as it is. Else only the text blocks asked for, each still named by its id.
  const markdown = scope === "document" ? toMarkdown(editor.doc, { ids: true }) : toMarkdown({ blocks }, { ids: true });
  if (markdown.length > MAX_CHECK_MARKDOWN) return say("The document is too long to check at once. Select a part of it.");
  const model = chooseModel();
  const actor = agentActor(model);
  const on = skills.active();
  const abort = new AbortController();
  begin(`Checking ${scopeNames[scope]}…${skillNote(on)}`, { cancel: () => abort.abort(), usesStatus: false }, actor);
  let message = "";
  try {
    const answer = await collectAnswer(model.run({ kind: "check", markdown, skills: on }, abort.signal), checkLimits.maxChars);
    if (abort.signal.aborted) message = "Cancelled.";
    else {
      const parsed = parseCheckResult(answer, on.map((skill) => skill.name));
      if (!parsed.ok) message = parsed.error.message;
      else {
        const isFinished = undoableFrom(actor);
        const outcome = await applyCheckEdits(editor, parsed.value.edits, {
          actor,
          shown,
          // The model reads whole blocks, and may have something to say about the person's own words in them.
          ...(scope === "agent" ? { mayChange: agentText.covers } : {}),
          saveDetails: saveNote,
        });
        isFinished();
        await showKinds();
        const ownWords = outcome.skipped.filter(({ why }) => why === "not_asked").length;
        const skipped = outcome.skipped.length - ownWords + parsed.value.dropped;
        const count = outcome.applied.length;
        message = `Checked ${scopeNames[scope]}: ${count} suggestion${count === 1 ? "" : "s"}${ownWords > 0 ? `, ${ownWords} about your own words left out` : ""}${skipped > 0 ? `, ${skipped} skipped (the words were not found once, or the text changed)` : ""}.${skillNote(on)}`;
      }
    }
  } catch (error) {
    message = messageForFailure(error, abort.signal.aborted);
  } finally {
    end(message);
  }
}

// ---- Buttons and keys.

kept.onStateChange((state) => {
  const line = byId("kept-state");
  if (line.textContent !== state) line.textContent = state;
});
// Half a rewrite looks like a finished one, and accepting it would lose the rest of the words.
kept.onCutOff((suggestion) => {
  takeOutReplacement(editor, suggestion, you);
  say("The page closed while the agent was rewriting. Your words are as they were.");
});
/** Puts `blocks` in place of the whole document as one edit of the person, with the caret at the end of the block `caretIn`. */
function replaceDocument(blocks: readonly Block[], caretIn: Block): Result<unknown> {
  isDocumentReplaced = active !== null;
  active?.cancel();
  const caret = { blockId: caretIn.id, offset: contentText(caretIn.content!).length };
  return editor.apply({
    ops: [
      ...editor.doc.blocks.map((block) => ({ type: "remove_block" as const, blockId: block.id })),
      ...blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })),
    ],
    actor: you,
    selectionAfter: { kind: "text", anchor: caret, head: caret },
  });
}
// No question first: it is one undo step, so nothing is lost by a wrong press.
byId("start-over").addEventListener("click", () => {
  const starter = starterDoc(createBlockId(), createBlockId()).blocks;
  const result = replaceDocument(starter, starter[1]!);
  element.view?.focus();
  say(result.ok ? "Started over. Undo brings your text back." : result.error.message);
  if (result.ok && kept.isUnreadable) void kept.forgetUnreadable().catch(() => undefined);
});
const documentFile = byId<HTMLInputElement>("document-file");
byId("open-document").addEventListener("click", () => documentFile.click());
documentFile.addEventListener("change", () => {
  const file = documentFile.files?.[0];
  documentFile.value = "";
  if (file) void openDocument(file);
});
async function openDocument(file: File): Promise<void> {
  if (file.size > maxDocumentFileBytes) return say("The file is too large. Open a part of it.");
  let text: string;
  try {
    text = await file.text();
  } catch {
    return say("The file could not be read.");
  }
  const read = readOpenedDocument(text, editor.schema.spec);
  if (!read.ok) return say(read.error.message);
  const first = [...textBlocks({ blocks: read.value })][0];
  if (!first) return say("The file has no text.");
  const result = replaceDocument(read.value, first);
  if (result.ok) element.view?.focus();
  say(result.ok ? `Opened ${truncateUnits(file.name, 80)}. Undo brings your earlier text back.` : result.error.message);
}
byId("draft").addEventListener("click", draft);
// The first action for a visitor: the demo brief, written by the demo model whatever key is set. The button stays enabled (a disabled one drops keyboard focus); a press while the agent works does nothing.
byId("try-it").addEventListener("click", () => {
  if (active) return;
  const first = editor.doc.blocks[0];
  void streamBlocks("Drafting with the demo model…", { kind: "draft", brief: tryItBrief }, first ? { after: first.id } : "caret", "direct", chooseModel(true));
});
for (const field of [briefField, outlineField]) {
  field.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !active) {
      event.preventDefault();
      draft();
    }
  });
}
byId("check").addEventListener("click", () => void runCheck());
for (const command of ["rewrite", "shorten", "expand", "continue"] as const) byId(`cmd-${command}`).addEventListener("click", () => void runCommand(command));
const focusText = (): void => element.view?.focus();
mountActionMenu(byId("tone-menu"), (value) => {
  const tone = tones.find((known) => known === value);
  if (tone) void changeTone(tone);
}, focusText);
mountActionMenu(byId("convert-menu"), (value) => void turnInto(value === "table" ? "table" : "list"), focusText);
mountActionMenu(byId("check-menu"), (value) => {
  const scope = (Object.keys(scopeNames) as CheckScope[]).find((known) => known === value);
  if (scope) void runCheck(scope);
}, focusText);

window.molatWriter = {
  controller: editor,
  changes,
  isBusy: () => active !== null,
  useModel: (model) => void (testModel = model),
  skills,
};
