// <molat-editor> on each example backend in examples/backends, on the page examples/backends/editor describes.
// ?backend=local works by itself. The others need their server, which e2e/backends.spec.ts starts.
import type { Backend, Identity } from "@molat/backend";
import { createMolatBackend } from "@molat/backend-molat";
import "@molat/elements";
import "@molat/elements/styles.css";
import type { Doc } from "@molat/engine";
import { createAppwriteBackend } from "@molat/example-backend-appwrite";
import { openPage, type DocumentPage } from "@molat/example-backend-editor";
import { createRestDocumentStore } from "@molat/example-backend-rest";
import { createSsePresenceChannel, createSseUpdateChannel } from "@molat/example-backend-rest-sse";
import type { InputMode } from "@molat/view";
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

const byId = (id: string): HTMLElement => document.getElementById(id)!;
const page: DocumentPage = {
  editor: document.querySelector("molat-editor")!,
  toolbar: document.querySelector("molat-toolbar")!,
  syncStatus: document.querySelector("molat-sync-status")!,
  status: byId("status"),
  people: byId("peers"),
  conflict: byId("conflict"),
  conflictText: byId("conflict-text"),
  openTheirs: byId("open-theirs"),
  replaceTheirs: byId("replace-theirs"),
};

function backendOf(kind: string): Backend {
  const connection = { baseUrl: "/molat", token: identity.token! };
  if (kind === "rest") return { identity, documents: createRestDocumentStore(connection) };
  if (kind === "rest-sse") {
    return { identity, updates: (id) => createSseUpdateChannel(connection, id), presence: (id) => createSsePresenceChannel(connection, id) };
  }
  if (kind === "appwrite") {
    const client = new Client().setEndpoint(query.get("endpoint")!).setProject(query.get("project")!);
    // A real app signs in with Account; the test signs in on the mock and hands the session over.
    client.setSession(sessionStorage.getItem("credential")!);
    return createAppwriteBackend({ client }, identity);
  }
  if (kind === "molat") {
    // A real app asks its own server for the token.
    const token = async (): Promise<string> => sessionStorage.getItem("credential")!;
    return createMolatBackend({ url: query.get("endpoint")!, identity: { ...identity, token } });
  }
  return { identity };
}

page.editor.viewOptions = { input };
document.getElementById("backend")!.textContent = kind;
openPage(backendOf(kind), documentId, page, { starter, saveAfterMs: 200 }).then(
  (opened) => void (window.closeDocument = () => opened.close()),
  (error: unknown) => void (page.status.textContent = `error: ${error instanceof Error ? error.message : String(error)}`),
);
