// The live demo without its page: the visitor's and the agent's copies of one document, and the connection between them.
import { createBlockId, createEditor, findBlock } from "@molat/engine";
import type { Actor, BlockId, Doc, Editor, Point } from "@molat/engine";
import { bindEditor, bindYDoc, createPresence, readDoc, type Presence, type YDocBinding } from "@molat/sync";
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import * as Y from "yjs";
import { AgentText } from "./agent-text.ts";
import { CopyConnection, fromPeer } from "./copy-connection.ts";
import { appendTask, launchPlan } from "./launch-plan.ts";
import { ScriptedAgent, type AgentStatus } from "./scripted-agent.ts";
import { TransactionLog } from "./transaction-log.ts";

export const visitorActor: Actor = { kind: "user", id: "ana" };
export const agentActor: Actor = { kind: "agent", id: "agent", model: "scripted", runId: "landing-demo" };

/** One participant's copy: a Y.Doc, the editor on it and who is where. */
interface Copy {
  readonly ydoc: Y.Doc;
  readonly editor: Editor;
  readonly presence: Presence;
  readonly awareness: Awareness;
}

/** `peer` is the only other participant, so every change that arrives is theirs. */
function createCopy(ydoc: Y.Doc, actor: Actor, peer: Actor): Copy {
  const editor = createEditor({ doc: readDoc(ydoc), actor });
  const binding: YDocBinding = bindEditor(ydoc, editor, { remoteActor: peer, canWrite: true });
  const awareness = new Awareness(ydoc);
  return { ydoc, editor, awareness, presence: createPresence(awareness, { actor, binding }) };
}

function seed(ydoc: Y.Doc, doc: Doc): void {
  const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
  binding.applyOperations(doc.blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })));
  binding.destroy();
}

export class DemoSession {
  readonly agentText = new AgentText();
  readonly log = new TransactionLog();
  readonly #visitor: Copy;
  readonly #agent: Copy;
  readonly #scriptedAgent: ScriptedAgent;
  readonly #listeners = new Set<() => void>();
  readonly #connection: CopyConnection;

  constructor() {
    const visitorDoc = new Y.Doc();
    const agentDoc = new Y.Doc();
    seed(visitorDoc, launchPlan);
    this.#connection = new CopyConnection(visitorDoc, agentDoc);
    this.#visitor = createCopy(visitorDoc, visitorActor, agentActor);
    this.#agent = createCopy(agentDoc, agentActor, visitorActor);
    this.#scriptedAgent = new ScriptedAgent(this.#agent.editor);

    this.#agent.awareness.on("update", (_change: unknown, origin: unknown) => {
      if (this.isOnline && origin !== fromPeer) this.#sendAgentPresence();
    });
    this.#visitor.editor.subscribe((change) => {
      if (!change.docChanged) return;
      this.agentText.follow(change);
      this.log.add(change);
      this.#notify();
    });
    this.log.note(`loaded · ${launchPlan.blocks.length} blocks`);
  }

  /** The visitor's editor: what the page shows. */
  get editor(): Editor {
    return this.#visitor.editor;
  }

  /** The editor on the agent's copy. */
  get agentEditor(): Editor {
    return this.#agent.editor;
  }

  get isOnline(): boolean {
    return this.#connection.isOnline;
  }

  /** Whether edits of the visitor are held back until the connection returns. How many isn't told: each key press is one. */
  get hasWaitingEdits(): boolean {
    return this.#connection.waitingIn(this.#visitor.ydoc) > 0;
  }

  get agentStatus(): AgentStatus {
    return this.#scriptedAgent.status;
  }

  /** Where the agent's caret is in the visitor's copy, or null when it isn't writing or can't be reached. */
  get agentCaret(): Point | null {
    const selection = this.#visitor.presence.peers().find((peer) => peer.isAgent)?.selection;
    return selection?.kind === "text" ? selection.head : null;
  }

  /** Lets the agent do its next bit of work, or with `isInstant` all of it. */
  runAgent(isInstant: boolean): void {
    if (this.agentStatus === "done") return;
    const before = this.agentStatus;
    if (isInstant) this.#scriptedAgent.finishNow();
    else this.#scriptedAgent.tick();
    const isTyping = this.agentStatus === "typing";
    if (isTyping || before === "typing") this.#agent.presence.setSelection(isTyping ? this.#agent.editor.selection : null);
    if (isTyping || this.agentStatus !== before) this.#notify();
  }

  addTask(text: string): void {
    appendTask(this.editor, { text, taskId: createBlockId(), paragraphId: createBlockId() });
  }

  toggleTask(id: BlockId): void {
    const task = findBlock(this.editor.doc, id);
    if (task) this.editor.apply({ ops: [{ type: "set_block", blockId: id, attrs: { ...task.attrs, checked: task.attrs?.checked !== true } }], actor: visitorActor });
  }

  goOffline(): void {
    if (!this.isOnline) return;
    this.#connection.goOffline();
    removeAwarenessStates(this.#visitor.awareness, [this.#agent.ydoc.clientID], fromPeer);
    this.log.note("offline · your edits stay in your copy");
    this.#notify();
  }

  /** Brings the two copies together: each gets exactly what it is missing. */
  goOnline(): void {
    if (this.isOnline) return;
    const crossing = [...(this.hasWaitingEdits ? ["your edits sent"] : []), ...(this.#connection.waitingIn(this.#agent.ydoc) > 0 ? ["the agent's received"] : [])];
    this.log.note(`online · ${crossing.join(", ") || "nothing was waiting"}`);
    this.#connection.goOnline();
    // Shared again, so the visitor's copy takes it as news.
    this.#agent.presence.setSelection(this.agentStatus === "typing" ? this.#agent.editor.selection : null);
    this.#notify();
  }

  /** Called after anything the page shows has changed. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  destroy(): void {
    this.#listeners.clear();
    for (const { ydoc } of [this.#visitor, this.#agent]) ydoc.destroy();
  }

  #sendAgentPresence(): void {
    const { awareness, ydoc } = this.#agent;
    applyAwarenessUpdate(this.#visitor.awareness, encodeAwarenessUpdate(awareness, [ydoc.clientID]), fromPeer);
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) listener();
  }
}
