// The document and its writing skills, kept in this browser by @molat/offline: a reload shows them again, and other tabs with Writer open follow along.
import { contentText, textBlocks } from "@molat/engine";
import type { BlockId, Doc, Editor } from "@molat/engine";
import { clearLocalCopy, OfflineProvider, type SyncErrorCode } from "@molat/offline";
import { bindEditor, bindYDoc, readDoc } from "@molat/sync";
import * as Y from "yjs";
import { readWordRanges, type WordRange } from "./agent-text.ts";
import type { ShelvedSkill } from "./skill-shelf.ts";
import { parseSkill, skillLimits } from "./skill.ts";
import { checkKinds, kindLabels, type CheckKind } from "./check-result.ts";

/** What a suggestion carries beside the document. */
export interface SuggestionNote {
  readonly reason: string;
  readonly alternatives: readonly string[];
  readonly skill?: string;
  readonly kind?: CheckKind;
}

export interface KeptDraft {
  /** The document as it was when the page opened: the kept one, or the initial one on a first visit. */
  readonly doc: Doc;
  /** The kept suggestion notes, by suggestion id. */
  readonly notes: ReadonlyMap<string, SuggestionNote>;
  /** Keeps every later change `editor` makes. Its doc must still be `doc`. */
  follow(editor: Editor): void;
  keepNote(suggestion: string, note: SuggestionNote): void;
  /** The skills installed for the document, and which are on. */
  skills(): readonly ShelvedSkill[];
  keepSkills(shelved: readonly ShelvedSkill[]): void;
  /** Calls `listener` after another tab changes the skills. */
  onSkillsFromOtherTab(listener: () => void): void;
  /** Which words of each block the agent wrote. */
  agentText(): ReadonlyMap<BlockId, readonly WordRange[]>;
  keepAgentText(blockId: BlockId, ranges: readonly WordRange[]): void;
  /** Calls `listener` with each block for which another tab keeps other words. */
  onAgentTextFromOtherTab(listener: (blockId: BlockId, ranges: readonly WordRange[]) => void): void;
  /** Calls `listener` now, and whenever what the page should say about keeping the draft may have changed. */
  onStateChange(listener: (state: string) => void): void;
  /** Notes that a suggestion is being written, so a page that opens after this one closed midway can take it out. Call the result when the writing is over. */
  startWriting(suggestion: string): () => void;
  /** Calls `listener` with each suggestion whose writing was cut off by its page closing. One another tab is still writing waits until that tab is done or gone. */
  onCutOff(listener: (suggestion: string) => void): void;
  /** Whether an earlier document is stored here that can't be read. `forgetUnreadable` deletes it and keeps this one instead. */
  readonly isUnreadable: boolean;
  forgetUnreadable(): Promise<void>;
  /** Calls `listener` with each note another tab adds. */
  onNoteFromOtherTab(listener: (suggestion: string, note: SuggestionNote) => void): void;
}

/** Why the draft isn't kept: what the store says, or no answer from it at all. */
export type NotKept = SyncErrorCode | "no-answer";

/** How long the page waits for the browser to open its storage before it opens without it. */
const maxLoadMs = 5_000;
/** How long after a suggestion is done its lock is held, so the other tabs have heard that it is. */
const lockAfterDoneMs = 1_000;

/** The starting document as one Yjs update, the same bytes in every tab: two tabs that both start from it have it once, not twice. */
function startingUpdate(initial: Doc): Uint8Array {
  const ydoc = new Y.Doc();
  ydoc.clientID = 1;
  const writer = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
  writer.applyOperations(initial.blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })));
  writer.destroy();
  return Y.encodeStateAsUpdate(ydoc);
}

/** Opens the draft kept in this browser, or `initial` when there is none. When the browser can't keep it, the draft lives in the page only and the state says so. */
export async function openKeptDraft(documentId: string, initial: Doc): Promise<KeptDraft> {
  const ydoc = new Y.Doc();
  let provider = new OfflineProvider({ documentId, doc: ydoc });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hasAnswered = await Promise.race([provider.whenLoaded.then(() => true), new Promise<false>((resolve) => (timer = setTimeout(resolve, maxLoadMs, false)))]);
  clearTimeout(timer);
  // Closed, so a late answer can't put the stored text into the one being typed.
  if (!hasAnswered) void provider.destroy();
  if (readDoc(ydoc).blocks.length === 0) Y.applyUpdate(ydoc, startingUpdate(initial));
  const stored = ydoc.getMap<unknown>("writer-suggestion-notes");
  const notes = new Map<string, SuggestionNote>();
  for (const [suggestion, value] of stored) {
    const note = readNote(value);
    if (note) notes.set(suggestion, note);
  }
  // The text of each skill by id, and one list with their order and which are on, so turning one on doesn't write every text again.
  const skillTexts = ydoc.getMap<unknown>("writer-skill-texts");
  const skillList = ydoc.getMap<unknown>("writer-skill-list");
  // Offsets in pairs, by block: [from, to, from, to].
  const agentWords = ydoc.getMap<unknown>("writer-agent-text");
  const writing = ydoc.getMap<unknown>("writer-unfinished-suggestions");
  const cutOff = [...writing.keys()];
  const lockOf = (suggestion: string): string => `${documentId}/writing/${suggestion}`;
  const notKept = (): NotKept | undefined => (hasAnswered ? provider.error?.code : "no-answer");
  let tell = (): void => {};
  return {
    doc: readDoc(ydoc),
    notes,
    follow: (editor) => void bindEditor(ydoc, editor, { canWrite: true }),
    keepNote: (suggestion, note) => void stored.set(suggestion, note),
    skills: () => readKeptSkills(skillList.get("skills"), (id) => skillTexts.get(id)),
    keepSkills(shelved) {
      ydoc.transact(() => {
        const ids = new Set(shelved.map(({ skill }) => skill.id));
        for (const id of [...skillTexts.keys()]) if (!ids.has(id)) skillTexts.delete(id);
        for (const { skill } of shelved) if (skillTexts.get(skill.id) !== skill.text) skillTexts.set(skill.id, skill.text);
        skillList.set("skills", shelved.map(({ skill, isOn }) => ({ id: skill.id, isOn })));
      });
    },
    onSkillsFromOtherTab(listener) {
      skillList.observe((event) => {
        if (!event.transaction.local) listener();
      });
    },
    agentText: () => new Map([...textBlocks(readDoc(ydoc))].map((block) => [block.id, readWordRanges(agentWords.get(block.id), contentText(block.content!).length)])),
    keepAgentText(blockId, ranges) {
      if (ranges.length === 0) agentWords.delete(blockId);
      else agentWords.set(blockId, ranges.flatMap(({ from, to }) => [from, to]));
    },
    onAgentTextFromOtherTab(listener) {
      agentWords.observe((event) => {
        if (!event.transaction.local) for (const blockId of event.keysChanged) listener(blockId, readWordRanges(agentWords.get(blockId), Number.MAX_SAFE_INTEGER));
      });
    },
    startWriting(suggestion) {
      writing.set(suggestion, true);
      let release = (): void => {};
      const isOver = new Promise<void>((resolve) => (release = resolve));
      void navigator.locks?.request(lockOf(suggestion), () => isOver);
      return () => {
        writing.delete(suggestion);
        setTimeout(release, lockAfterDoneMs);
      };
    },
    onCutOff(listener) {
      for (const suggestion of cutOff) {
        const takeOut = (): void => {
          if (!writing.has(suggestion)) return;
          listener(suggestion);
          writing.delete(suggestion);
        };
        // The page that writes it holds the lock, and the browser frees it when that page is gone.
        if (navigator.locks) void navigator.locks.request(lockOf(suggestion), takeOut);
        else takeOut();
      }
    },
    get isUnreadable() {
      return notKept() === "local-copy-unreadable";
    },
    async forgetUnreadable() {
      await provider.destroy();
      await clearLocalCopy({ documentId }, { force: true });
      provider = new OfflineProvider({ documentId, doc: ydoc });
      provider.onChange(tell);
      await provider.whenLoaded;
      tell();
    },
    onStateChange(listener) {
      tell = () => listener(keptState(notKept()));
      provider.onChange(tell);
      tell();
    },
    onNoteFromOtherTab(listener) {
      stored.observe((event) => {
        if (event.transaction.local) return;
        for (const suggestion of event.keysChanged) {
          const note = readNote(stored.get(suggestion));
          if (note) listener(suggestion, note);
        }
      });
    },
  };
}

/** What the page says about where the draft is. */
export function keptState(error: NotKept | undefined): string {
  if (error === undefined) return "Your document is kept in this browser, on this device only.";
  if (error === "storage-full") return "This browser's storage is full: your latest changes are lost when you reload or close the page.";
  if (error === "local-copy-unreadable") return "Not kept: an earlier document here can't be read. Start over removes it, and keeps this one.";
  if (error === "no-answer") return "Not kept: this browser's storage didn't answer. An earlier document may still be there: copy what you need from this page, then reload.";
  return "Not kept: this browser can't store it. The text is lost when you reload or close the page.";
}

/**
 * The kept skills, read as the untrusted text they were when installed: no more entries than can be installed, and each
 * text goes through the skill reader and its caps again. Whatever doesn't read is left out.
 */
export function readKeptSkills(list: unknown, textOf: (id: string) => unknown): ShelvedSkill[] {
  if (!Array.isArray(list)) return [];
  const shelved: ShelvedSkill[] = [];
  for (const entry of list.slice(0, skillLimits.maxInstalled) as unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const { id, isOn } = entry as Record<string, unknown>;
    const text = typeof id === "string" ? textOf(id) : undefined;
    const parsed = typeof text === "string" ? parseSkill(text) : undefined;
    if (parsed?.ok) shelved.push({ skill: parsed.value, isOn: isOn === true });
  }
  return shelved;
}

/** A stored note, or null when it isn't one (an older or newer version of the page may have written it). */
export function readNote(value: unknown): SuggestionNote | null {
  if (typeof value !== "object" || value === null) return null;
  const { reason, alternatives, skill, kind } = value as Record<string, unknown>;
  if (typeof reason !== "string" || !Array.isArray(alternatives) || !alternatives.every((wording) => typeof wording === "string")) return null;
  const known = checkKinds.find((candidate) => candidate === kind);
  return { reason: known ? withoutKind(reason, kindLabels[known]) : reason, alternatives, ...(typeof skill === "string" ? { skill } : {}), ...(known ? { kind: known } : {}) };
}

/** Earlier versions of the page wrote the kind in front of the reason too ("Grammar: …"), and now the card shows it by itself. */
function withoutKind(reason: string, label: string): string {
  return reason === label ? "" : reason.startsWith(`${label}: `) ? reason.slice(label.length + 2) : reason;
}
