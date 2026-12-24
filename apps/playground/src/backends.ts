// <molat-editor> on each example backend in examples/backends, on the page examples/backends/editor describes.
// ?backend=local and ?backend=branches (a stand-in for a GitHub repository with a protected main) work by themselves. The others need their server, which e2e/backends.spec.ts starts.
import { isBackendError, type Backend, type Identity } from "@molat/backend";
import "@molat/elements";
import "@molat/elements/styles.css";
import type { Doc } from "@molat/engine";
import { createAppwriteBackend } from "@molat/example-backend-appwrite";
import { openPage } from "@molat/example-backend-editor";
import { followingVersion, openGitHubPage, showBranch, type GitHubPage } from "@molat/example-backend-github";
import { createRestDocumentStore } from "@molat/example-backend-rest";
import { createSsePresenceChannel, createSseUpdateChannel } from "@molat/example-backend-rest-sse";
import type { InputMode } from "@molat/view";
import { Client } from "appwrite";
import { standInRepository } from "./stand-in-repository.ts";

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
const page: GitHubPage = {
  editor: document.querySelector("molat-editor")!,
  toolbar: document.querySelector("molat-toolbar")!,
  syncStatus: document.querySelector("molat-sync-status")!,
  status: byId("status"),
  people: byId("peers"),
  conflict: byId("conflict"),
  conflictText: byId("conflict-text"),
  openTheirs: byId("open-theirs"),
  replaceTheirs: byId("replace-theirs"),
  history: document.querySelector("molat-history-panel")!,
  branch: document.querySelector("molat-branch-bar")!,
  openBranch(name) {
    query.set("branch", name);
    location.search = query.toString();
  },
};

async function backendOf(kind: string): Promise<Backend> {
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
    // With import(), as in main.ts: the two pages share this code.
    const { createMolatBackend } = await import("@molat/backend-molat");
    return createMolatBackend({ url: query.get("endpoint")!, identity: { ...identity, token } });
  }
  return { identity };
}

/** Where the tab keeps the GitHub token. No other backend on this page reads it. */
const gitHubTokenKey = "github-token";

/** ?endpoint= for the GitHub mode. The token goes there, so it may only be a path of this page's own server. */
function gitHubEndpoint(): string | null {
  const endpoint = query.get("endpoint");
  if (endpoint === null) return null;
  const url = new URL(endpoint, location.href);
  if (url.origin !== location.origin) throw new Error("the endpoint must be on this page's own server");
  return url.origin + url.pathname;
}

/** A file of ?owner= and ?repo=, on ?branch= (main) below ?folder=. With ?endpoint=, a test's GitHub answers instead of api.github.com. */
async function openRepository(): ReturnType<typeof openGitHubPage> {
  const endpoint = gitHubEndpoint();
  const token = sessionStorage.getItem(gitHubTokenKey) ?? prompt("A GitHub token with Contents read and write on this repository. It stays in this tab.");
  if (!token) throw new Error("this page needs a GitHub token: reload it to enter one");
  const repository = {
    owner: query.get("owner")!,
    repo: query.get("repo")!,
    branch: query.get("branch") ?? "main",
    folder: query.get("folder") ?? "",
    token,
    actor: identity.actor,
    ...(endpoint ? { fetch: (url: unknown, init?: RequestInit) => fetch(String(url).replace("https://api.github.com", endpoint), init) } : {}),
  };
  try {
    const opened = await openGitHubPage(repository, documentId, page, { starter, ...(endpoint ? { saveAfterMs: 200 } : {}) });
    // Kept only once it has worked, so a mistyped one is asked for again.
    sessionStorage.setItem(gitHubTokenKey, token);
    return opened;
  } catch (error) {
    if (isBackendError(error) && error.kind === "unauthorized") sessionStorage.removeItem(gitHubTokenKey);
    throw error;
  }
}

/** A document on ?branch= (main) of a repository in this tab, whose main branch refuses saves. */
async function openStandIn(): ReturnType<typeof openGitHubPage> {
  const storeOn = standInRepository(starter);
  const name = query.get("branch") ?? "main";
  const seen = followingVersion(storeOn(name));
  const opened = await openPage({ identity, documents: seen.documents }, documentId, page, { starter, saveAfterMs: 200 });
  if (opened.kind !== "saved") throw new TypeError("a backend with documents only opens as a saved document");
  showBranch(page, documentId, opened, { name, into: "main", person: user, storeOn, shown: seen });
  return opened;
}

page.editor.viewOptions = { input };
document.getElementById("backend")!.textContent = kind;
const opening = kind === "github" ? openRepository() : kind === "branches" ? openStandIn() : backendOf(kind).then((backend) => openPage(backend, documentId, page, { starter, saveAfterMs: 200 }));
opening.then(
  (opened) => void (window.closeDocument = () => opened.close()),
  (error: unknown) => void (page.status.textContent = `error: ${error instanceof Error ? error.message : String(error)}`),
);
