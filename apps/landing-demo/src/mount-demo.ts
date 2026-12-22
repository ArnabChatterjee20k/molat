// The live demo on the page: the visitor's copy in <molat-editor>, and the tabs, chips and controls around it.
import "@molat/elements";
import "@molat/elements/styles.css";
import "./live-demo.css";
import type { MolatEditor } from "@molat/elements";
import type { Block, Editor, EditorController } from "@molat/engine";
import { toMarkdown } from "@molat/format";
import type { BlockRenderer, InputMode } from "@molat/view";
import { DemoSession, visitorActor } from "./demo-session.ts";

declare global {
  interface Window {
    /** The demo's two editors, for e2e tests and poking in the console. */
    molatLandingDemo: { readonly visitor: Editor; readonly agent: Editor };
  }
}

/** Time between two characters of the agent's typing. */
const TICK_MS = 55;
const LOG_LINES_SHOWN = 9;
/** How much of the demo box is on screen before the agent works. */
const WATCHED_SHARE = 0.25;
const AGENT_HIGHLIGHT = "molat-agent-text";

export function mountDemo(box: HTMLElement): void {
  const part = <T extends HTMLElement>(selector: string): T => box.querySelector<T>(selector)!;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const docPanel = part("[data-panel=doc]");
  const viewButtons = [...box.querySelectorAll<HTMLButtonElement>("[data-view]")];
  const taskInput = part<HTMLInputElement>("[data-draft]");
  const undoButton = part("[data-undo]");
  const offlineButton = part("[data-offline]");

  let session = new DemoSession();
  let shownView = "doc";
  let isWatched = false;
  let isDrawPending = false;

  /** A task with a checkbox that works, and a badge when the agent added it. */
  const taskItem: BlockRenderer = (block, document) => {
    const dom = document.createElement("li");
    const checkbox = document.createElement("button");
    checkbox.type = "button";
    checkbox.className = "todo-box";
    checkbox.contentEditable = "false";
    checkbox.setAttribute("role", "checkbox");
    checkbox.setAttribute("aria-label", "Done");
    // The caret stays in the text while a box is ticked with the pointer.
    checkbox.addEventListener("mousedown", (event) => event.preventDefault());
    checkbox.addEventListener("click", () => session.toggleTask(block.id));
    const contentDOM = document.createElement("div");
    const badge = document.createElement("span");
    badge.className = "agent-badge";
    badge.contentEditable = "false";
    badge.textContent = "agent";
    badge.hidden = true;
    dom.append(checkbox, contentDOM, badge);
    const update = (shown: Block): boolean => {
      const isDone = shown.attrs?.checked === true;
      checkbox.setAttribute("aria-checked", String(isDone));
      checkbox.textContent = isDone ? "✓" : "";
      return true;
    };
    update(block);
    return { dom, contentDOM, update };
  };

  const editorElement = document.createElement("molat-editor");
  editorElement.setAttribute("aria-label", "Launch plan");
  const input = (new URLSearchParams(location.search).get("input") as InputMode | null) ?? "auto";
  editorElement.viewOptions = { actor: visitorActor, input, blocks: { task_item: taskItem } };
  const bubbleMenu = document.createElement("molat-bubble-menu");
  const linkPopover = document.createElement("molat-link-popover");
  linkPopover.id = "demo-links";
  bubbleMenu.setAttribute("link-popover", linkPopover.id);
  const slashMenu = document.createElement("molat-slash-menu");
  slashMenu.surface = editorElement;
  const agentCaret = document.createElement("span");
  agentCaret.className = "agent-caret";
  agentCaret.hidden = true;

  /** Shows a session, new or replayed. */
  const show = (next: DemoSession): void => {
    session = next;
    session.onChange(scheduleDraw);
    window.molatLandingDemo = { visitor: session.editor, agent: session.agentEditor };
    for (const element of [editorElement, bubbleMenu, linkPopover, slashMenu] as { controller: EditorController | null }[]) element.controller = session.editor;
    scheduleDraw();
  };

  // ---- Drawing: once per frame at most, after the view has drawn the document.

  const scheduleDraw = (): void => {
    if (isDrawPending) return;
    isDrawPending = true;
    requestAnimationFrame(() => {
      isDrawPending = false;
      draw();
    });
  };

  const draw = (): void => {
    for (const button of viewButtons) {
      const isShown = button.dataset.view === shownView;
      button.setAttribute("aria-pressed", String(isShown));
      part(`[data-panel=${button.dataset.view}]`).hidden = !isShown;
    }
    if (shownView === "doc") drawAgentMarks();
    if (shownView === "md") part("[data-markdown]").textContent = toMarkdown(session.editor.doc, { ids: true });
    if (shownView === "log") drawLog();
    const { isOnline, waitingEdits } = session;
    part("[data-agent-status]").textContent = isOnline || session.agentStatus === "done" ? session.agentStatus : "in its own copy";
    part("[data-sync-dot]").className = `dot ${isOnline ? "dot-green" : "dot-yellow"}`;
    part("[data-sync-label]").textContent = isOnline ? "Synced" : `Offline · ${waitingEdits} ${waitingEdits === 1 ? "edit" : "edits"} waiting`;
    offlineButton.setAttribute("aria-pressed", String(!isOnline));
    offlineButton.textContent = isOnline ? "Go offline" : "Go back online";
    // Not `disabled`, which would drop keyboard focus after the last undo.
    undoButton.setAttribute("aria-disabled", String(!session.editor.can("undo")));
  };

  /** Marks what the agent wrote, without touching the document's DOM: a CSS highlight, badges and its caret. */
  const drawAgentMarks = (): void => {
    const view = editorElement.view;
    if (!view) return;
    const caret = session.agentCaret;
    const ranges: Range[] = [];
    for (const blockId of session.agentText.blockIds()) {
      for (const { from, to } of session.agentText.spansIn(blockId)) {
        const start = view.domFromPoint({ blockId, offset: from });
        const end = view.domFromPoint({ blockId, offset: to });
        if (!start || !end) continue;
        const range = document.createRange();
        range.setStart(start.node, start.offset);
        range.setEnd(end.node, end.offset);
        ranges.push(range);
      }
    }
    if ("highlights" in CSS) CSS.highlights.set(AGENT_HIGHLIGHT, new Highlight(...ranges));
    for (const badge of editorElement.querySelectorAll<HTMLElement>(".agent-badge")) {
      const task = badge.closest<HTMLElement>("li")!;
      const isBeingWritten = caret !== null && task.querySelector(`[data-block-id="${CSS.escape(caret.blockId)}"]`) !== null;
      badge.hidden = !session.agentText.hasInserted(task.dataset.blockId ?? "") || isBeingWritten;
    }
    const rect = caret && view.rectOf({ kind: "text", anchor: caret, head: caret });
    agentCaret.hidden = !rect;
    if (!rect) return;
    const panel = docPanel.getBoundingClientRect();
    agentCaret.style.transform = `translate(${rect.x - panel.x}px, ${rect.y - panel.y}px)`;
    agentCaret.style.height = `${rect.height}px`;
  };

  const drawLog = (): void => {
    part("[data-log]").replaceChildren(
      ...session.log.lines.slice(-LOG_LINES_SHOWN).map(({ author, kind, text }) => {
        const line = document.createElement("div");
        line.className = "log-entry";
        const authorName = document.createElement("span");
        authorName.className = `log-actor is-${kind}`;
        authorName.textContent = author;
        const what = document.createElement("span");
        what.className = "log-text";
        what.textContent = text;
        line.append(authorName, what);
        return line;
      }),
    );
  };

  /** Tells the editor about a caret move it hasn't heard of yet: a change from the agent would undo the move (#712). */
  const keepCaretMove = (): void => {
    if (editorElement.contains(document.activeElement)) editorElement.view?.readDOMSelection();
  };

  // ---- Controls.

  const addTask = (): void => {
    const text = taskInput.value.trim();
    if (text === "") return;
    session.addTask(text);
    taskInput.value = "";
  };
  for (const button of viewButtons) {
    button.addEventListener("click", () => {
      shownView = button.dataset.view!;
      draw();
    });
  }
  part("[data-add]").addEventListener("click", addTask);
  taskInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) addTask();
  });
  undoButton.addEventListener("click", () => void session.editor.command("undo"));
  offlineButton.addEventListener("click", () => {
    keepCaretMove();
    if (session.isOnline) session.goOffline();
    else session.goOnline();
  });
  // A press on these keeps the caret in the text.
  for (const button of [undoButton, offlineButton]) button.addEventListener("mousedown", (event) => event.preventDefault());
  part("[data-replay]").addEventListener("click", () => {
    session.destroy();
    shownView = "doc";
    show(new DemoSession());
  });

  // ---- Start: the editor takes the place of the static HTML, which holds the same text.

  show(session);
  docPanel.replaceChildren(editorElement, agentCaret, bubbleMenu, linkPopover, slashMenu);
  new MutationObserver(scheduleDraw).observe(editorElement, { childList: true, characterData: true, subtree: true });
  new ResizeObserver(scheduleDraw).observe(docPanel);
  for (const control of box.querySelectorAll<HTMLButtonElement | HTMLInputElement>("[data-demo-control]")) control.disabled = false;
  new IntersectionObserver((entries) => (isWatched = entries.at(-1)!.isIntersecting), { threshold: WATCHED_SHARE }).observe(box);
  setInterval(() => {
    if (!isWatched || session.agentStatus === "done") return;
    keepCaretMove();
    session.runAgent(reducedMotion.matches);
  }, TICK_MS);
}
