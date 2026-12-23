// Molat Writer: an agent drafts with you, rewrites on request, and checks the document with suggestions.
import "@molat/elements";
import "@molat/elements/styles.css";
import type { MolatBlockMenu, MolatEditor, MolatLinkPopover, MolatMathPopover, MolatStreamStatus, MolatSuggestionCard, MolatSuggestionsPanel, MolatTableMenu, MolatToolbar } from "@molat/elements";
import { blockHash, contentText, createBlockId, createEditor, findBlock, findSuggestions, textBlocks } from "@molat/engine";
import type { Actor, Block, BlockId, Doc, Editor } from "@molat/engine";
import { startStreamSession, toMarkdown, type StreamPlace, type StreamSession } from "@molat/format";
import type { InputMode } from "@molat/view";
import { createMemoryBackend } from "@molat/backend-conformance/memory";
import { applyCheckEdits, checkKinds, checkLimits, kindLabels, parseCheckResult, type CheckKind } from "./check-result.ts";
import { startSuggestedReplacement, takeOutReplacement } from "./replace-stream.ts";
import { openKeptDraft, type SuggestionNote } from "./kept-draft.ts";
import { truncateUnits } from "./plain-text.ts";
import { learnSkill } from "./brand-voice.ts";
import { messageForFailure } from "./run-message.ts";
import { createSkillShelf } from "./skill-shelf.ts";
import { mountSkillPicker } from "./skill-picker.ts";
import type { Skill } from "./skill.ts";
import { createStubModel } from "./stub-model.ts";
import { collectAnswer, createProviderModel, providerChoices, type ProviderChoice, type WriterCommand, type WriterModel, type WriterTask } from "./writer-model.ts";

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
      /** The skills installed in this tab and which are on. */
      skills: ReturnType<typeof createSkillShelf>;
    };
  }
}

const you: Actor = { kind: "user", id: "you" };
const documentId = "molat-writer";
const params = new URLSearchParams(location.search);
const input = (params.get("input") as InputMode | null) ?? "auto";
const tryItBrief = "A launch post for the offline-sync feature, 600 words, for developers";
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
byId<MolatLinkPopover>("links").controller = editor;
byId<MolatTableMenu>("table-menu").controller = editor;
byId<MolatBlockMenu>("block-menu").controller = editor;
byId<MolatMathPopover>("math-popover").controller = editor;
byId<MolatSuggestionsPanel>("panel").controller = editor;
const streamStatus = byId<MolatStreamStatus>("stream-status");
streamStatus.controller = editor;
const briefField = byId<HTMLTextAreaElement>("brief");
const statusLine = byId("status");
const cancelButton = byId<HTMLButtonElement>("cancel");
const kindsList = byId("kinds");

// What a suggestion carries beside the document (its reason and other wordings) lives in the memory backend.
const store = createMemoryBackend().backend({ actor: you }).suggestionDetails!;
const card = byId<MolatSuggestionCard>("card");
card.controller = editor;
card.details = (id) => store.get(documentId, id);

/** The kind of each suggestion the check made, for "accept all grammar fixes". */
const kindOfSuggestion = new Map<string, CheckKind>();

/** Shows a kept note on its suggestion's card and in the list of kinds. */
function showNote(suggestion: string, { kind, ...details }: SuggestionNote): void {
  if (kind) kindOfSuggestion.set(suggestion, kind);
  void store.put(documentId, suggestion, details).catch(() => undefined);
}
/** Saves what a suggestion carries, for its card now and after a reload. */
async function saveNote(suggestion: string, note: SuggestionNote): Promise<void> {
  const { kind: _kind, ...details } = note;
  await store.put(documentId, suggestion, details);
  kept.keepNote(suggestion, note);
}
for (const [suggestion, note] of kept.notes) showNote(suggestion, note);
kept.onNoteFromOtherTab((suggestion, note) => {
  showNote(suggestion, note);
  drawKinds();
});

const changes: Window["molatWriter"]["changes"] = [];
editor.subscribe((change) => {
  if (changes.length < 10_000) changes.push({ actor: change.actor, docChanged: change.docChanged });
  if (change.docChanged) drawKinds();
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
const agentButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-agent]")];

const skills = createSkillShelf();
mountSkillPicker(skills, { learn: (sample, signal) => learnSkill(chooseModel(), sample, signal) });
/** " Skills on: A, B." while skills are on, else nothing. */
const skillNote = (on: readonly Skill[]): string => (on.length === 0 ? "" : ` Skills on: ${on.map((skill) => skill.name).join(", ")}.`);
const removePartialButton = byId<HTMLButtonElement>("remove-partial");
/** The session of a draft or continue that failed partway, whose text is still in the document. */
let partialSession: StreamSession | null = null;

function say(text: string): void {
  statusLine.textContent = text;
}

function begin(label: string, run: ActiveRun): void {
  active = run;
  partialSession = null;
  removePartialButton.hidden = true;
  // The buttons stay enabled (a disabled button drops keyboard focus); a press while the agent works does nothing.
  for (const button of agentButtons) button.setAttribute("aria-busy", "true");
  cancelButton.hidden = run.usesStatus;
  say(label);
}

function end(message: string): void {
  active = null;
  streamStatus.session = null;
  for (const button of agentButtons) button.removeAttribute("aria-busy");
  // Cancel hides itself when the run ends: focus goes back to the text instead of the page.
  if (document.activeElement === cancelButton) element.view?.focus();
  cancelButton.hidden = true;
  say(message);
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
  say(removed.ok ? "Removed what the agent wrote." : removed.error.message);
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

function agentActor(model: WriterModel): Actor {
  return { kind: "agent", id: "molat-writer", model: model.name, runId: `run-${createBlockId()}` };
}

// ---- Draft from a brief, and continue or expand: whole blocks streamed into the document.

async function streamBlocks(label: string, task: Exclude<WriterTask, { kind: "learn" }>, at: StreamPlace, mode: "direct" | "suggested", model: WriterModel = chooseModel()): Promise<void> {
  const actor = agentActor(model);
  const on = skills.active();
  const started = startStreamSession({ controller: editor, schema: editor.schema.spec, at, ...(mode === "direct" ? { actor } : { asSuggestion: { author: actor } }) });
  if (!started.ok) return say(started.error.message);
  const session = started.value;
  const abort = new AbortController();
  streamStatus.session = session;
  // Cancel from the status element ends the model's stream too.
  const stopWatching = session.subscribe(() => {
    if (session.state === "cancelled") abort.abort();
  });
  begin(`${label}${skillNote(on)}`, { cancel: () => void session.cancel(), usesStatus: true });
  let message = "";
  try {
    const result = await session.consume(model.run({ ...task, skills: on }, abort.signal), abort.signal);
    if (session.state === "cancelled" || abort.signal.aborted) message = "Cancelled.";
    else if (result.ok) message = `${mode === "direct" ? "Done." : "Suggested. Accept or reject it in the panel."}${skillNote(on)}`;
    else {
      message = result.error.message;
      // What arrived before the failure is still in the document: offer to take it out.
      if (session.blockIds.length > 0) {
        partialSession = session;
        message += " What the agent wrote so far is still in the document.";
      }
    }
  } catch (error) {
    message = messageForFailure(error, abort.signal.aborted);
  } finally {
    stopWatching();
    end(message);
    removePartialButton.hidden = partialSession === null;
  }
}

function draftFromBrief(): void {
  if (active) return;
  const brief = briefField.value.trim();
  if (brief === "") return say("Write a brief first.");
  const first = editor.doc.blocks[0];
  void streamBlocks("Drafting…", { kind: "draft", brief }, first ? { after: first.id } : "caret", "direct");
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

async function runCommand(command: WriterCommand): Promise<void> {
  if (active) return;
  const target = commandTarget();
  if (!target) return say("Put the caret in a paragraph with text, or select some words.");
  if (command === "continue") return streamBlocks("Continuing…", { kind: "command", command, text: target.text }, { after: target.blockId }, "direct");
  if (command === "expand") return streamBlocks("Expanding…", { kind: "command", command, text: target.text }, { after: target.blockId }, "suggested");
  const model = chooseModel();
  const actor = agentActor(model);
  const on = skills.active();
  const started = startSuggestedReplacement(editor, target, actor);
  if (!started.ok) return say(started.error.message);
  const replacement = started.value;
  const isWritten = kept.startWriting(replacement.suggestion);
  const abort = new AbortController();
  begin(`${command === "rewrite" ? "Rewriting…" : "Shortening…"}${skillNote(on)}`, { cancel: () => (abort.abort(), void replacement.cancel()), usesStatus: false });
  let message = "";
  try {
    for await (const piece of model.run({ kind: "command", command, text: target.text, skills: on }, abort.signal)) {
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
        await saveNote(replacement.suggestion, { reason: `${command === "rewrite" ? "Rewrite" : "Shorter"}: you asked for this.`, alternatives: [], ...(on.length > 0 ? { skill: truncateUnits(on.map((skill) => skill.name).join(", "), 128) } : {}) }).catch(() => undefined);
        message = "Suggested. Accept or reject it on the card.";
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

// ---- Check: a review pass over the document or the selection, applied as suggestions.

/** The text blocks the check looks at: those the selection covers, else every text block. */
function blocksToCheck(): { readonly blocks: readonly Block[]; readonly scope: "selection" | "document" } {
  const selection = editor.selection;
  const all = [...textBlocks(editor.doc)];
  if (selection.kind === "text" && selection.anchor.blockId !== selection.head.blockId) {
    const first = all.findIndex((block) => block.id === selection.anchor.blockId);
    const last = all.findIndex((block) => block.id === selection.head.blockId);
    if (first !== -1 && last !== -1) return { blocks: all.slice(Math.min(first, last), Math.max(first, last) + 1), scope: "selection" };
  }
  if (selection.kind === "text" && selection.anchor.blockId === selection.head.blockId && selection.anchor.offset !== selection.head.offset) {
    const only = findBlock(editor.doc, selection.head.blockId);
    if (only?.content) return { blocks: [only], scope: "selection" };
  }
  return { blocks: all, scope: "document" };
}

async function runCheck(): Promise<void> {
  if (active) return;
  const { blocks, scope } = blocksToCheck();
  const shown = new Map<BlockId, string>(blocks.map((block) => [block.id, blockHash(block)]));
  const checked = blocks.filter((block) => contentText(block.content!).trim() !== "");
  if (checked.length === 0) return say("There is nothing to check yet.");
  // Whole document: the Markdown as it is. A selection: only its text blocks, each still named by its id.
  const markdown = scope === "document" ? toMarkdown(editor.doc, { ids: true }) : toMarkdown({ blocks }, { ids: true });
  if (markdown.length > MAX_CHECK_MARKDOWN) return say("The document is too long to check at once. Select a part of it.");
  const model = chooseModel();
  const actor = agentActor(model);
  const on = skills.active();
  const abort = new AbortController();
  begin(`${scope === "selection" ? "Checking the selection…" : "Checking the document…"}${skillNote(on)}`, { cancel: () => abort.abort(), usesStatus: false });
  let message = "";
  try {
    const answer = await collectAnswer(model.run({ kind: "check", markdown, skills: on }, abort.signal), checkLimits.maxChars);
    if (abort.signal.aborted) message = "Cancelled.";
    else {
      const parsed = parseCheckResult(answer, on.map((skill) => skill.name));
      if (!parsed.ok) message = parsed.error.message;
      else {
        const outcome = await applyCheckEdits(editor, parsed.value.edits, {
          actor,
          shown,
          saveDetails: saveNote,
        });
        for (const { suggestion, edit } of outcome.applied) kindOfSuggestion.set(suggestion, edit.kind);
        drawKinds();
        const skipped = outcome.skipped.length + parsed.value.dropped;
        const count = outcome.applied.length;
        message = `Checked the ${scope}: ${count} suggestion${count === 1 ? "" : "s"}${skipped > 0 ? `, ${skipped} skipped (the words were not found once, or the text changed)` : ""}.${skillNote(on)}`;
      }
    }
  } catch (error) {
    message = messageForFailure(error, abort.signal.aborted);
  } finally {
    end(message);
  }
}

// ---- Suggestions by kind: accept or reject every one of a kind in one step.

function suggestionsOfKind(kind: CheckKind): string[] {
  return findSuggestions(editor.doc).filter((suggestion) => kindOfSuggestion.get(suggestion.id) === kind).map((suggestion) => suggestion.id);
}

function drawKinds(): void {
  // One pass over the suggestions, whatever the number of kinds.
  const counts = new Map<CheckKind, number>();
  for (const suggestion of findSuggestions(editor.doc)) {
    const kind = kindOfSuggestion.get(suggestion.id);
    if (kind !== undefined) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const rows: HTMLElement[] = [];
  for (const kind of checkKinds) {
    const count = counts.get(kind) ?? 0;
    if (count === 0) continue;
    const row = document.createElement("li");
    row.className = "kind-row";
    const name = document.createElement("span");
    name.textContent = `${kindLabels[kind]} (${count})`;
    row.append(name);
    for (const action of ["accept", "reject"] as const) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "molat-button";
      button.dataset.kind = kind;
      button.dataset.action = action;
      button.textContent = action === "accept" ? "Accept all" : "Reject all";
      button.setAttribute("aria-label", `${action === "accept" ? "Accept" : "Reject"} all ${kindLabels[kind].toLowerCase()}`);
      button.addEventListener("mousedown", (event) => event.preventDefault());
      row.append(button);
    }
    rows.push(row);
  }
  kindsList.replaceChildren(...rows);
  kindsList.parentElement!.hidden = rows.length === 0;
}

kindsList.addEventListener("click", (event) => {
  const button = (event.target as Element).closest<HTMLButtonElement>("button[data-kind]");
  if (!button) return;
  const ids = suggestionsOfKind(button.dataset.kind as CheckKind);
  if (ids.length === 0) return;
  editor.run(button.dataset.action === "accept" ? "acceptSuggestions" : "rejectSuggestions", { suggestions: ids });
  element.view?.focus();
});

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
// No question first: it is one undo step, so nothing is lost by a wrong press.
byId("start-over").addEventListener("click", () => {
  active?.cancel();
  const title = createBlockId();
  const notes = createBlockId();
  const starter = starterDoc(title, notes).blocks;
  const caret = { blockId: notes, offset: contentText(starter[1]!.content!).length };
  const result = editor.apply({
    ops: [
      ...editor.doc.blocks.map((block) => ({ type: "remove_block" as const, blockId: block.id })),
      ...starter.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })),
    ],
    actor: you,
    selectionAfter: { kind: "text", anchor: caret, head: caret },
  });
  element.view?.focus();
  say(result.ok ? "Started over. Undo brings your text back." : result.error.message);
  if (result.ok && kept.isUnreadable) void kept.forgetUnreadable().catch(() => undefined);
});
byId("draft").addEventListener("click", draftFromBrief);
// The first action for a visitor: the demo brief, written by the demo model whatever key is set. The button stays enabled (a disabled one drops keyboard focus); a press while the agent works does nothing.
byId("try-it").addEventListener("click", () => {
  if (active) return;
  const first = editor.doc.blocks[0];
  void streamBlocks("Drafting with the demo model…", { kind: "draft", brief: tryItBrief }, first ? { after: first.id } : "caret", "direct", chooseModel(true));
});
briefField.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !active) {
    event.preventDefault();
    draftFromBrief();
  }
});
byId("check").addEventListener("click", () => void runCheck());
for (const command of ["rewrite", "shorten", "expand", "continue"] as const) byId(`cmd-${command}`).addEventListener("click", () => void runCommand(command));

window.molatWriter = {
  controller: editor,
  changes,
  isBusy: () => active !== null,
  useModel: (model) => void (testModel = model),
  skills,
};
drawKinds();
