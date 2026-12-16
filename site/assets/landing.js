// The landing page: the live demo, the suggestion and comment mocks, and the code tabs.
(() => {
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  // ---- Code tabs: one panel per example; the pressed tab shows its panel.
  const tabButtons = [...document.querySelectorAll("[data-code-tab]")];
  const codeCopy = document.getElementById("code-copy");
  for (const button of tabButtons) {
    button.addEventListener("click", () => {
      for (const other of tabButtons) {
        const isPicked = other === button;
        other.setAttribute("aria-pressed", String(isPicked));
        document.getElementById(`code-${other.dataset.codeTab}`).hidden = !isPicked;
      }
      if (codeCopy) codeCopy.dataset.copyTarget = `code-${button.dataset.codeTab}-text`;
    });
  }

  // ---- Suggestion mock: accept or reject, then show it again.
  const review = document.querySelector("[data-review]");
  if (review) {
    const setReview = (state) => {
      for (const part of review.querySelectorAll("[data-review-show]")) part.hidden = !part.dataset.reviewShow.split(" ").includes(state);
    };
    review.querySelector("[data-review-accept]").addEventListener("click", () => setReview("accepted"));
    review.querySelector("[data-review-reject]").addEventListener("click", () => setReview("rejected"));
    review.querySelector("[data-review-reset]").addEventListener("click", () => setReview("pending"));
  }

  // ---- Comment thread mock: resolve and reopen.
  const thread = document.querySelector("[data-thread]");
  if (thread) {
    const setResolved = (isResolved) => {
      thread.querySelector("[data-thread-open]").hidden = isResolved;
      thread.querySelector("[data-thread-resolved]").hidden = !isResolved;
    };
    thread.querySelector("[data-thread-resolve]").addEventListener("click", () => setResolved(true));
    thread.querySelector("[data-thread-reopen]").addEventListener("click", () => setResolved(false));
  }

  // ---- The live demo: an agent types into a shared document while you edit it.
  const demo = document.querySelector("[data-demo]");
  if (!demo) return;
  const docPanel = demo.querySelector("[data-panel=doc]");
  const markdownOut = demo.querySelector("[data-markdown]");
  const logOut = demo.querySelector("[data-log]");
  const agentStatusOut = demo.querySelector("[data-agent-status]");
  const syncDot = demo.querySelector("[data-sync-dot]");
  const syncLabel = demo.querySelector("[data-sync-label]");
  const draftInput = demo.querySelector("[data-draft]");
  const offlineButton = demo.querySelector("[data-offline]");
  const viewButtons = [...demo.querySelectorAll("[data-view]")];

  // What the agent does, in order: two new tasks, then a sentence added to p1.
  const steps = [
    { kind: "todo", id: "t2", text: "Two people can edit the same paragraph" },
    { kind: "todo", id: "t3", text: "Agents edit blocks by id, with their own undo" },
    { kind: "append", id: "p1", text: " Each step has an owner and a date." },
  ];
  const tickMs = 55;

  // A task is a task_item (id) holding one paragraph (paragraphId), as in the default schema.
  const firstState = () => ({
    blocks: [
      { id: "h1", type: "h1", text: "Q3 launch plan", agentFrom: -1 },
      { id: "p1", type: "p", text: "We ship the editor in three steps.", agentFrom: -1 },
      { id: "h2", type: "h2", text: "Step 1: the core", agentFrom: -1 },
      { id: "t1", paragraphId: "p2", type: "todo", text: "Typing, undo and paste work in every browser", done: true, agentFrom: -1 },
    ],
    nextParagraph: 3,
    history: [],
    log: [{ actor: "system", text: "loaded · 4 blocks" }],
    view: "doc",
    offline: false,
    pending: 0,
    step: 0,
    typing: null,
    wait: 12,
    made: 0,
  });
  let state = firstState();

  const update = (changes) => {
    state = { ...state, ...changes };
  };
  const addLog = (actor, text) => [...state.log, { actor, text }];
  const pendingAfterEdit = () => (state.offline ? state.pending + 1 : 0);

  /** One step of the agent. Returns false when it has nothing to do. */
  const agentTick = () => {
    if (state.offline) return false;
    if (state.wait > 0 && !reducedMotion.matches) {
      update({ wait: state.wait - 1 });
      return true;
    }
    if (!state.typing) {
      if (state.step >= steps.length) return false;
      const step = steps[state.step];
      let blocks = state.blocks;
      if (step.kind === "todo") {
        blocks = [...blocks, { id: step.id, paragraphId: `p${state.nextParagraph}`, type: "todo", text: "", done: false, agentFrom: 0 }];
        update({ nextParagraph: state.nextParagraph + 1 });
      }
      const target = blocks.find((block) => block.id === step.id);
      if (!target) {
        update({ step: state.step + 1, wait: 0 });
        return true;
      }
      const start = target.text.length;
      blocks = blocks.map((block) => (block.id === step.id && block.agentFrom < 0 ? { ...block, agentFrom: start } : block));
      update({ blocks, typing: { ...step, pos: 0, start, paragraphId: target.paragraphId } });
      return true;
    }
    const typing = state.typing;
    if (!state.blocks.some((block) => block.id === typing.id)) {
      update({ typing: null, step: state.step + 1, wait: 0 });
      return true;
    }
    if (typing.pos < typing.text.length) {
      const count = reducedMotion.matches ? typing.text.length - typing.pos : 1;
      const typed = typing.text.slice(typing.pos, typing.pos + count);
      update({
        blocks: state.blocks.map((block) => (block.id === typing.id ? { ...block, text: block.text + typed } : block)),
        typing: { ...typing, pos: typing.pos + count },
      });
      return true;
    }
    const ops = typing.kind === "todo"
      ? `insert_block ${typing.id} · insert_inline ${typing.paragraphId} +${typing.text.length}`
      : `insert_inline ${typing.id} @${typing.start} +${typing.text.length}`;
    update({ typing: null, step: state.step + 1, wait: 24, log: addLog("agent", ops) });
    return true;
  };

  const tick = () => {
    let changed = agentTick();
    // With reduced motion the agent's text appears at once: run its steps to the end in one go.
    if (reducedMotion.matches) while (changed && agentTick());
    if (changed) render();
  };

  const toggleTask = (id) => {
    const block = state.blocks.find((candidate) => candidate.id === id);
    if (!block) return;
    update({
      blocks: state.blocks.map((candidate) => (candidate.id === id ? { ...candidate, done: !candidate.done } : candidate)),
      log: addLog("ana", `set_block ${id} checked: ${!block.done}`),
      history: [...state.history, { kind: "toggle", id }],
      pending: pendingAfterEdit(),
    });
    render();
  };

  const addTask = () => {
    const text = draftInput.value.trim();
    if (!text) return;
    const id = `a${state.made + 1}`;
    const paragraphId = `p${state.nextParagraph}`;
    update({
      blocks: [...state.blocks, { id, paragraphId, type: "todo", text, done: false, agentFrom: -1 }],
      nextParagraph: state.nextParagraph + 1,
      made: state.made + 1,
      log: addLog("ana", `insert_block ${id} · insert_inline ${paragraphId} +${text.length}`),
      history: [...state.history, { kind: "add", id }],
      pending: pendingAfterEdit(),
    });
    draftInput.value = "";
    render();
  };

  const undoMine = () => {
    const history = state.history;
    if (history.length === 0) {
      update({ log: addLog("ana", "undo · nothing of yours to undo") });
      render();
      return;
    }
    const last = history[history.length - 1];
    const blocks = last.kind === "add"
      ? state.blocks.filter((block) => block.id !== last.id)
      : state.blocks.map((block) => (block.id === last.id ? { ...block, done: !block.done } : block));
    const what = last.kind === "add" ? "insert_block" : "set_block";
    update({
      blocks,
      history: history.slice(0, -1),
      log: addLog("ana", `undo · reverts ana’s ${what} ${last.id}, agent edits kept`),
      pending: pendingAfterEdit(),
    });
    render();
  };

  const toggleOffline = () => {
    if (state.offline) update({ offline: false, pending: 0, log: addLog("system", `online · ${state.pending} waiting ${state.pending === 1 ? "edit" : "edits"} synced`) });
    else update({ offline: true, log: addLog("system", "offline · edits are kept locally") });
    render();
    if (!state.offline) tick();
  };

  // ---- Rendering. Rows are kept per block, so a focused checkbox keeps its focus while the agent types.
  const rows = new Map();
  const textClass = (block) => (block.type === "h1" ? "demo-h1" : block.type === "h2" ? "demo-h2" : block.done ? "demo-done" : "");

  const makeRow = (block) => {
    const element = document.createElement("div");
    element.className = block.type === "todo" ? "demo-row is-todo" : "demo-row";
    const row = { element, box: null, text: document.createElement("span"), before: document.createTextNode(""), agent: document.createElement("span"), caret: document.createElement("span"), badge: document.createElement("span") };
    if (block.type === "todo") {
      row.box = document.createElement("button");
      row.box.type = "button";
      row.box.className = "todo-box";
      row.box.setAttribute("role", "checkbox");
      row.box.addEventListener("click", () => toggleTask(block.id));
      element.append(row.box);
    }
    row.agent.className = "agent-text";
    row.caret.className = "agent-caret";
    row.badge.className = "agent-badge";
    row.badge.textContent = "agent";
    row.text.append(row.before, row.agent, row.caret);
    element.append(row.text, row.badge);
    return row;
  };

  const renderDoc = () => {
    const shown = new Set();
    let previous = null;
    for (const block of state.blocks) {
      shown.add(block.id);
      let row = rows.get(block.id);
      if (!row) {
        row = makeRow(block);
        rows.set(block.id, row);
      }
      const expectedNext = previous ? previous.nextSibling : docPanel.firstChild;
      if (expectedNext !== row.element) docPanel.insertBefore(row.element, expectedNext);
      previous = row.element;

      const cut = block.agentFrom < 0 ? block.text.length : block.agentFrom;
      const isTyping = !!state.typing && state.typing.id === block.id;
      row.text.className = textClass(block);
      row.before.data = block.text.slice(0, cut);
      row.agent.textContent = block.text.slice(cut);
      row.agent.hidden = row.agent.textContent === "";
      row.caret.hidden = !isTyping;
      row.badge.hidden = !(block.agentFrom === 0 && block.text.length > 0 && !isTyping);
      if (row.box) {
        row.box.setAttribute("aria-checked", String(!!block.done));
        row.box.setAttribute("aria-label", `Done: ${block.text}`);
        row.box.textContent = block.done ? "✓" : "";
      }
    }
    for (const [id, row] of rows) {
      if (shown.has(id)) continue;
      row.element.remove();
      rows.delete(id);
    }
    // Rows from the HTML (before this script ran) are not in `rows`: drop them.
    for (const child of [...docPanel.children]) if (![...rows.values()].some((row) => row.element === child)) child.remove();
  };

  /** The document as Molat Markdown with block ids. The tasks are one task_list, l1. */
  const markdown = () => {
    const lines = [];
    let isInList = false;
    for (const block of state.blocks) {
      if (block.type === "todo") {
        const path = isInList ? `${block.id}/${block.paragraphId}` : `l1/${block.id}/${block.paragraphId}`;
        if (!isInList && lines.length) lines.push("");
        lines.push(`- [${block.done ? "x" : " "}] ${block.text} <!-- b:${path} -->`);
        isInList = true;
        continue;
      }
      if (lines.length) lines.push("");
      isInList = false;
      const prefix = block.type === "h1" ? "# " : block.type === "h2" ? "## " : "";
      lines.push(`${prefix}${block.text} <!-- b:${block.id} -->`);
    }
    return lines.join("\n");
  };

  const renderLog = () => {
    logOut.replaceChildren();
    for (const entry of state.log.slice(-9)) {
      const line = document.createElement("div");
      line.className = "log-entry";
      const actor = document.createElement("span");
      actor.className = `log-actor is-${entry.actor}`;
      actor.textContent = entry.actor;
      const text = document.createElement("span");
      text.className = "log-text";
      text.textContent = entry.text;
      line.append(actor, text);
      logOut.append(line);
    }
  };

  const render = () => {
    for (const button of viewButtons) {
      const isPicked = button.dataset.view === state.view;
      button.setAttribute("aria-pressed", String(isPicked));
      demo.querySelector(`[data-panel=${button.dataset.view}]`).hidden = !isPicked;
    }
    if (state.view === "doc") renderDoc();
    if (state.view === "md") markdownOut.textContent = markdown();
    if (state.view === "log") renderLog();
    agentStatusOut.textContent = state.offline ? "waiting for connection" : state.typing ? "typing" : state.step >= steps.length ? "done" : "thinking";
    syncDot.className = `dot ${state.offline ? "dot-yellow" : "dot-green"}`;
    syncLabel.textContent = state.offline ? `Offline · ${state.pending} ${state.pending === 1 ? "edit" : "edits"} waiting` : "Synced";
    offlineButton.setAttribute("aria-pressed", String(state.offline));
    offlineButton.textContent = state.offline ? "Go back online" : "Go offline";
  };

  for (const button of viewButtons) {
    button.addEventListener("click", () => {
      update({ view: button.dataset.view });
      render();
    });
  }
  demo.querySelector("[data-add]").addEventListener("click", addTask);
  draftInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") addTask();
  });
  demo.querySelector("[data-undo]").addEventListener("click", undoMine);
  offlineButton.addEventListener("click", toggleOffline);
  demo.querySelector("[data-replay]").addEventListener("click", () => {
    state = firstState();
    render();
    tick();
  });

  render();
  tick();
  setInterval(tick, tickMs);
})();
