// <molat-editor> on each example backend in examples/backends, connected as examples/backends/editor does it.
// ?backend=local works by itself. The others need their server, which e2e/backends.spec.ts starts.
import type { Backend, Identity } from "@molat/backend";
import { createMolatBackend } from "@molat/backend-molat";
import type { MolatEditor, MolatSyncStatus, MolatToolbar } from "@molat/elements";
import "@molat/elements";
import type { Doc, Editor } from "@molat/engine";
import { createAppwriteBackend } from "@molat/example-backend-appwrite";
import { openCollaborative, openLocal, openSaved } from "@molat/example-backend-editor";
import { createRestDocumentStore } from "@molat/example-backend-rest";
import { createSsePresenceChannel, createSseUpdateChannel } from "@molat/example-backend-rest-sse";
import { renderReadOnly, type InputMode } from "@molat/view";
import { Client } from "appwrite";

declare global {
  interface Window {
    /** Closes the document, once its last edit is kept in this browser; for e2e tests, before a reload. */
    closeDocument(): Promise<void>;
  }
}

const query = new URLSearchParams(location.search);
const kind = query.get("backend") ?? "local";
const documentId = query.get("doc") ?? "playground";
const user = query.get("user") ?? "ada";
const input = (query.get("input") as InputMode | null) ?? "auto";
const identity: Identity = { actor: { kind: "user", id: user }, token: async () => `token:${user}` };
const starter: Doc = { blocks: [{ id: "start", type: "paragraph", content: [{ text: "Start" }] }] };

const element = document.querySelector<MolatEditor>("molat-editor")!;
const status = document.getElementById("status")!;

function show(editor: Editor, isReadOnly: boolean): void {
  if (isReadOnly) {
    const container = document.getElementById("read-only")!;
    const view = renderReadOnly(container);
    view.update(editor.doc.blocks);
    editor.subscribe(() => view.update(editor.doc.blocks));
    container.hidden = false;
    element.hidden = true;
    document.querySelector("molat-toolbar")!.hidden = true;
    return;
  }
  element.viewOptions = { actor: identity.actor, input };
  element.controller = editor;
  document.querySelector<MolatToolbar>("molat-toolbar")!.controller = editor;
}

async function collaborate(backend: Backend): Promise<void> {
  const opened = await openCollaborative(backend, documentId, { starter });
  window.closeDocument = () => opened.close();
  show(opened.editor, opened.isReadOnly);
  const badge = document.querySelector<MolatSyncStatus>("molat-sync-status")!;
  badge.provider = opened;
  badge.hidden = false;
  const showState = (): void => {
    status.textContent = opened.status;
    document.getElementById("peers")!.textContent = opened.peers.map(({ name, caret }) => (caret ? `${name} at ${caret.blockId}:${caret.offset}` : name)).join(", ");
  };
  opened.onChange(showState);
  // A peer's caret moves with the text, so an edit can change it too.
  opened.editor.subscribe(showState);
  showState();
}

async function saveAndLoad(backend: Backend): Promise<void> {
  const opened = await openSaved(backend, documentId, { starter, saveAfterMs: 200 });
  show(opened.editor, opened.isReadOnly);
  const conflict = document.getElementById("conflict")!;
  const showState = (): void => {
    status.textContent = opened.isReadOnly ? "read-only" : opened.status;
    conflict.hidden = opened.conflict === null;
    const draftId = opened.conflict?.draftId;
    document.getElementById("conflict-text")!.textContent = draftId ? `Someone else changed this document. Your version is kept as ${draftId}.` : "Someone else changed this document. Your version is only in this page.";
  };
  opened.onChange(showState);
  showState();
  document.getElementById("open-theirs")!.addEventListener("click", () => location.reload());
  document.getElementById("replace-theirs")!.addEventListener("click", () => void opened.replaceTheirs().catch(showError));
  addEventListener("beforeunload", (event) => {
    if (opened.status !== "saved") event.preventDefault();
  });
}

function open(): Promise<void> {
  const connection = { baseUrl: "/molat", token: identity.token! };
  if (kind === "rest") return saveAndLoad({ identity, documents: createRestDocumentStore(connection) });
  if (kind === "rest-sse") {
    return collaborate({ identity, updates: (id) => createSseUpdateChannel(connection, id), presence: (id) => createSsePresenceChannel(connection, id) });
  }
  if (kind === "appwrite") {
    const client = new Client().setEndpoint(query.get("endpoint")!).setProject(query.get("project")!);
    // A real app signs in with Account; the test signs in on the mock and hands the session over.
    client.setSession(sessionStorage.getItem("credential")!);
    return collaborate(createAppwriteBackend({ client }, identity));
  }
  if (kind === "molat") {
    // A real app asks its own server for the token.
    const token = async (): Promise<string> => sessionStorage.getItem("credential")!;
    return collaborate(createMolatBackend({ url: query.get("endpoint")!, identity: { ...identity, token } }));
  }
  return openLocal(identity, documentId, { starter }).then((opened) => {
    window.closeDocument = () => opened.close();
    show(opened.editor, false);
    const showState = (): void => void (status.textContent = opened.error ? opened.error.message : "kept in this browser");
    opened.onChange(showState);
    showState();
  });
}

function showError(error: unknown): void {
  status.textContent = `error: ${error instanceof Error ? error.message : String(error)}`;
}

document.getElementById("backend")!.textContent = kind;
open().catch(showError);
