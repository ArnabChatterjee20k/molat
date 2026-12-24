// What the examples in the docs use without saying where it comes from: the reader's own app, and values that
// an earlier example on the page made. Only check-types.ts reads this file; it is .mts so that no tsconfig includes it.
import type * as backendModule from "@molat/backend";
import type * as conformanceModule from "@molat/backend-conformance";
import type { GitDocumentStore, GitSaved, createGitDocumentStore as realCreateGitDocumentStore } from "@molat/backend-git";
import type { createGitHubStore as realCreateGitHubStore } from "@molat/backend-git/github";
import type * as elementsModule from "@molat/elements";
import type * as embedsModule from "@molat/embeds";
import type * as engine from "@molat/engine";
import type { OfflineProvider } from "@molat/offline";
import type * as serverModule from "@molat/server";
import type * as syncModule from "@molat/sync";
import type * as syncBackend from "@molat/sync/backend";
import type * as react from "react";
import type { Awareness } from "y-protocols/awareness";
import type * as Y from "yjs";

declare global {
  // The document and the editor.
  const doc: engine.Doc;
  const editor: engine.Editor;
  const agentTransaction: engine.TransactionInput;
  const editedText: string;
  const editedByModel: string;
  const element: embedsModule.MolatEmbed;
  function log(actor: engine.Actor, transaction: engine.Transaction): void;
  function useDoc(doc: engine.Doc): void;
  const pollBlock: engine.BlockDefinition;
  const bytes: Uint8Array;

  // The app's user and session.
  const user: { readonly id: string; readonly name: string };
  const actor: engine.Actor;
  const identity: backendModule.Identity & { token(): Promise<string> };
  const sessions: Map<string, { readonly id: string; readonly name: string; readonly userId: string }>;
  const userMayEdit: boolean;
  function fetchMolatToken(): Promise<string>;
  function fetchToken(): Promise<string>;
  function installationToken(): Promise<string>;
  function checkSession(token: string, documentId: string): Promise<serverModule.Authorization | null>;

  // Backends.
  const backend: backendModule.Backend;
  const documents: GitDocumentStore;
  const response: Response;
  const root: string;
  const baseVersion: string;
  const store: serverModule.DocumentStore;
  var id: string;
  var version: string;
  var editorDoc: engine.Doc;
  function openUpdates(documentId: string): backendModule.UpdateChannel;
  function openPresence(documentId: string): backendModule.PresenceChannel;
  function backendFor(role: string, actor?: engine.Actor): backendModule.Backend;
  const subject: Parameters<typeof conformanceModule.describeUpdateChannel>[1];
  const createGitDocumentStore: typeof realCreateGitDocumentStore;
  const createGitHubStore: typeof realCreateGitHubStore;
  const token: string;
  const createCollabServer: typeof serverModule.createCollabServer;
  const options: serverModule.CollabServerOptions;
  const describeUpdateChannel: typeof conformanceModule.describeUpdateChannel;
  const describeCommentStore: typeof conformanceModule.describeCommentStore;
  const describeSuggestionDetailsStore: typeof conformanceModule.describeSuggestionDetailsStore;
  const describeAssetStore: typeof conformanceModule.describeAssetStore;
  const connectBackend: typeof syncBackend.connectBackend;
  const opened: syncBackend.OpenedDocument;
  const documentId: string;
  function saveNow(): Promise<void>;

  // Collaboration.
  const ydoc: Y.Doc;
  const awareness: Awareness;
  const binding: syncModule.YDocBinding;
  const provider: OfflineProvider;
  const newKey: CryptoKey;
  const keyA: CryptoKey;
  const keyB: CryptoKey;

  // What the app shows and does.
  const editorElement: elementsModule.MolatEditor;
  function save(doc: engine.Doc): void;
  function showPeople(peers: readonly unknown[]): void;
  function showStatus(status: string): void;
  function showError(error: unknown): void;
  function askWhichVersion(draftId: string): void;
  function askToLoseEdits(error: unknown): Promise<boolean>;
  function warnThatEditsAreLost(code: string): void;

  // React.
  const useRef: typeof react.useRef;
  const useEffect: typeof react.useEffect;
  const ref: react.RefObject<elementsModule.MolatEditor | null>;
  function setSlide(index: number): void;
  function onDocChange(doc: engine.Doc): void;
  type MolatEditor = elementsModule.MolatEditor;

  // Types the interfaces in the docs name.
  type Doc = engine.Doc;
  type Actor = engine.Actor;
  type BlockId = engine.BlockId;
  type JsonValue = engine.JsonValue;
  type BlockSpec = engine.BlockSpec;
  type MarkSpec = engine.MarkSpec;
  type AtomSpec = engine.AtomSpec;
  type LoadedDocument = backendModule.LoadedDocument;
  type Unsubscribe = backendModule.Unsubscribe;
  type ChannelStatus = backendModule.ChannelStatus;
  type ChannelLimits = backendModule.ChannelLimits;
  type PresencePeer = backendModule.PresencePeer;
  type PresenceState = backendModule.PresenceState;
  type EmbedData = embedsModule.EmbedData;
}
