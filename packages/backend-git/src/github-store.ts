// A DocumentStore over the GitHub REST API: one Markdown file per document, one commit per save.
import { BackendError, isBackendError, type DocumentStore, type LoadedDocument } from "@molat/backend";
import { defaultSchemaSpec, type Actor, type Doc, type SchemaSpec } from "@molat/engine";
import { actorFromMessage, authorOf, singleLine, trailersOf } from "./commit-message.ts";
import { segmentsOfDocumentId } from "./document-id.ts";
import { readMarkdownFile, writeMarkdownFile, type MarkdownFileReadOptions } from "./markdown-file.ts";
import { mergeIntoFile } from "./merge-file.ts";
import type { GitHistoryEntry, GitSaveResult, SaveMerge } from "./saved-version.ts";

/** What the store accepts from the repository and from the API. Past a limit, saves reject with `too-large`; files over `maxFileBytes` also don't load. */
export interface GitHubLimits {
  /** The largest document file, in bytes. At most 1 MiB, which is what the contents API returns inline. */
  readonly maxFileBytes: number;
  /** The most parsing work one document file may need (`maxWork` of `fromMarkdown`). Saves over it are refused, so every saved document loads again. */
  readonly maxMarkdownWork: number;
  /** The most documents `listDocuments` returns. */
  readonly maxListedDocuments: number;
  /** The most bytes of one API answer the store reads; a longer answer is dropped and the call is `unavailable`. */
  readonly maxResponseBytes: number;
  /** How long one API request may take, in milliseconds. */
  readonly requestTimeoutMs: number;
}

export const defaultGitHubLimits: GitHubLimits = {
  maxFileBytes: 256 * 1024,
  maxMarkdownWork: 300_000,
  maxListedDocuments: 10_000,
  maxResponseBytes: 8 * 1024 * 1024,
  requestTimeoutMs: 30_000,
};

const inlineFileBytes = 1024 * 1024;

export interface GitHubStoreOptions {
  /** The repository's owner (user or organization) and name. */
  readonly owner: string;
  readonly repo: string;
  /** The branch documents are read from and saved to. Saves are commits on it. */
  readonly branch: string;
  /** The folder in the repository that holds the documents, such as `notes` or `docs/vault`. Default: the top of the repository. */
  readonly folder?: string;
  /**
   * A fine-grained token or a GitHub App installation token (contents: read and write on this repository), or a function that
   * returns the current one for each request. It is sent only in the `Authorization` header, only to the API's own host.
   */
  readonly token: string | (() => string | Promise<string>);
  /** Who saves are by: the commit author. A store is one actor; make another store for another actor. */
  readonly actor: Actor;
  /** A real address for a commit author. Without it the address is on `molat.invalid`, which can't receive mail. */
  readonly authorEmail?: (actor: Actor) => string | undefined;
  /** The API's address. Default `https://api.github.com`; for GitHub Enterprise Server, `https://host/api/v3`. Must be https. */
  readonly apiBaseUrl?: string;
  /** The `fetch` to use. Default: the global one. */
  readonly fetch?: typeof fetch;
  readonly limits?: Partial<GitHubLimits>;
  /** The schema files are read against. Default: the engine's default schema. */
  readonly schema?: SchemaSpec;
  /** Keep comment anchors and pending suggestions when reading a file. Default true, as in the local store. */
  readonly keepReviewMarks?: boolean;
  /** The clock, in milliseconds since 1970, used to turn the API's rate-limit reset time into a wait. Default `Date.now`. */
  readonly now?: () => number;
  /**
   * Default false: a save on a version that is no longer the file's is a `conflict`, as the DocumentStore rules say. When true,
   * a save on a stale version merges the changes made outside the editor (a commit, a pull request) into the document block by
   * block and saves the merge, as the local store's option of the same name does. The caller MUST replace its document with
   * `result.merge.doc` and continue from the returned version; only turn this on in a host that does that.
   */
  readonly mergeOutsideEdits?: boolean;
  /**
   * With `mergeOutsideEdits`: what a save does when both sides changed the same block (or one changed and one deleted it).
   * "reject" (default) fails the save with `conflict`. "keep-both" saves the merge with both texts and lists the conflicts.
   * An edit to a block that can't be told for sure in the file is always a `conflict`, as in the local store.
   */
  readonly blockConflicts?: "reject" | "keep-both";
}

/** A pull request on GitHub that asks to merge the store's branch into another. */
export interface GitHubPullRequest {
  readonly number: number;
  /** Its page on GitHub, an https address. */
  readonly url: string;
  /** False when it was open already. */
  readonly isNew: boolean;
}

/** A DocumentStore that also lists documents, reads a document's history, and restores an old version as a new commit. */
export interface GitHubDocumentStore extends DocumentStore {
  /**
   * Saves as a DocumentStore does: a save on a version that is no longer the file's is a `conflict`. With `mergeOutsideEdits`,
   * a file changed outside the editor since `baseVersion` is merged block by block instead, and the caller must adopt
   * `merge.doc`. The base text is the blob `baseVersion` names, from the store's recent loads and saves or else from the
   * repository's blobs API; when it isn't there, has no block ids, or the sides can't be merged (or conflict, with
   * `blockConflicts: "reject"`), the save is a `conflict`.
   */
  save(documentId: string, doc: Doc, baseVersion: string | null): Promise<GitSaveResult>;
  /** The ids of the documents in the folder, from the branch's file tree. `isTruncated` is true when there are more than the store lists. */
  listDocuments(): Promise<{ readonly documentIds: readonly string[]; readonly isTruncated: boolean }>;
  /** The commits that touched the document, newest first. Default 30, at most 100. A document with no commits has none. */
  listHistory(documentId: string, options?: { readonly limit?: number }): Promise<readonly GitHistoryEntry[]>;
  /** The document as committed in `commit`, or null when that commit has no such file. The version is that file's version. */
  loadAt(documentId: string, commit: string): Promise<LoadedDocument | null>;
  /** Saves the document as it was in `commit` on top of `baseVersion`, as one new commit. `baseVersion: null` re-creates a deleted document. */
  restore(documentId: string, commit: string, baseVersion: string | null): Promise<{ readonly version: string }>;
  /**
   * Makes the store's branch where the branch `from` is now, so documents can be opened and saved on it. A branch that is
   * there already is left as it is, and `isNew` is false. `not-found` when there is no branch `from`.
   *
   * With `opened`, a new branch starts where `from` last had the document at that version, so a save on that version goes in
   * whatever others changed on `from` since. It starts where `from` is now when its last 100 commits to the document don't have it.
   */
  startBranch(from: string, opened?: { readonly documentId: string; readonly version: string }): Promise<{ readonly isNew: boolean }>;
  /**
   * Asks to merge the store's branch into the branch `into`, after the saves already on their way. If that is asked in an
   * open pull request, that one is returned as it is. `invalid` when the store's branch has no commit that `into` doesn't
   * have. The token also needs the repository permission "Pull requests: read and write", else this is `forbidden`.
   */
  openPullRequest(into: string, text: { readonly title: string; readonly body?: string }): Promise<GitHubPullRequest>;
}

const maxHistoryEntries = 100;
/** How many recently loaded or saved file texts a store keeps as merge bases. */
const maxKnownFiles = 32;
const maxRedirects = 3;
const maxErrorBodyBytes = 64 * 1024;
const maxJsonDepth = 16;
const maxRetryAfterMs = 60 * 60 * 1000;
const defaultRetryAfterMs = 60 * 1000;
const branchMovedRetryMs = 500;
/** How long an answer about the token's access is used before GitHub is asked again. */
const accessKnownForMs = 60_000;
/** How long opening a document waits to hear about access. The document itself has usually arrived by then. */
const accessWaitMs = 1_500;
/** The longest title and text GitHub takes for a pull request, in characters. */
const maxPullRequestTitle = 256;
const maxPullRequestBody = 65_536;
/** What GitHub's 409 says when a rule of the branch, not another version of the file, refuses a commit. */
const branchRule = /rule violation|through a pull request|protected branch|approving review|status check/i;
const branchRuleProblem = "a rule of the repository doesn't allow commits to this branch (409)";
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ownerOrRepoName = /^[A-Za-z0-9_.-]{1,100}$/;
/** How the token of a GitHub App installation starts. */
const appTokenPrefix = "ghs_";
const tokenCharacters = /^[\x21-\x7e]+$/;

const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
const textEncoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads a property of an answer from the API. Own properties only, so `__proto__` and `constructor` never resolve. */
function field(record: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(record, name) ? record[name] : undefined;
}

function badAnswer(what: string): BackendError {
  return new BackendError("unavailable", `the GitHub API's answer is not what was asked for (${what})`);
}

/** Throws when JSON text nests deeper than `maxJsonDepth`. One pass, no recursion. */
function assertShallowJson(text: string): void {
  let depth = 0;
  let isInString = false;
  let isEscaped = false;
  for (let at = 0; at < text.length; at++) {
    const character = text.charCodeAt(at);
    if (isInString) {
      if (isEscaped) isEscaped = false;
      else if (character === 0x5c) isEscaped = true;
      else if (character === 0x22) isInString = false;
    } else if (character === 0x22) {
      isInString = true;
    } else if (character === 0x5b || character === 0x7b) {
      depth++;
      if (depth > maxJsonDepth) throw badAnswer("nested too deeply");
    } else if (character === 0x5d || character === 0x7d) {
      depth--;
    }
  }
}

function parseJson(text: string): unknown {
  assertShallowJson(text);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw badAnswer("not JSON");
  }
}

function hexOf(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** The SHA-1 Git gives a file's bytes (`blob <length>\0<bytes>`): the version the contents API reports. */
async function blobIdOf(bytes: Uint8Array): Promise<string> {
  const header = textEncoder.encode(`blob ${bytes.length}\0`);
  const whole = new Uint8Array(header.length + bytes.length);
  whole.set(header, 0);
  whole.set(bytes, header.length);
  return hexOf(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-1", whole)));
}

function base64Of(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
}

/** Decodes base64 as the contents API writes it (lines of 60 characters). Strict: anything else is refused. */
function bytesOfBase64(encoded: string): Uint8Array {
  const compact = encoded.replace(/[\r\n]/g, "");
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) throw badAnswer("bad base64");
  const binary = atob(compact);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at++) bytes[at] = binary.charCodeAt(at);
  return bytes;
}

/** Settles like `work`, or with `offline` as soon as `signal` aborts, even when the work itself never settles. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new BackendError("offline", "the GitHub API took too long to answer"));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function encodedPath(segments: readonly string[]): string {
  return segments.map(encodeURIComponent).join("/");
}

/** What is wrong with a branch name, or null: Git's own rules for a name. */
function branchNameProblem(name: unknown): string | null {
  if (typeof name !== "string" || name.length < 1 || name.length > 255 || /[\u0000-\u0020\u007f~^:?*[\\]|\.\.|\/\/|^[-/]|[/.]$|@\{/.test(name) || /\p{Surrogate}/u.test(name)) return "is not a valid branch name";
  if (name.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) return "is not a valid branch name (a part can't start with . or end with .lock)";
  return null;
}

interface ApiAnswer {
  readonly status: number;
  /** The JSON body, or undefined when the answer has none (a 404 that the call allows). */
  readonly json: unknown;
}

interface RequestSpec {
  readonly method: "GET" | "PUT" | "POST";
  /** Starts with `/`, already encoded. */
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  /** A 404 is an answer (the file isn't there), not an error. */
  readonly allowsNotFound?: boolean;
  /** What a 409 or 422 means for a call that isn't about a document. */
  readonly refusedBecause?: string;
}

interface FileAtRef {
  readonly sha: string;
  readonly bytes: Uint8Array;
}

/**
 * A DocumentStore over the GitHub REST API. A document id is a path without `.md` below `folder`: "notes/ideas" is
 * `notes/ideas.md`. The file holds Molat Markdown with block ids, front matter kept as it is, as in the local Git store.
 * A save is one commit on the branch by the store's actor (the commit's author; the committer is the token's owner).
 * A document's version is the file's Git blob id, and a save sends it back so GitHub itself refuses it (409) when the file
 * changed since: edits made outside the editor change it, and the next save is a `conflict`, or with `mergeOutsideEdits` a
 * block-by-block merge (see `GitHubDocumentStore.save`). Saves of one store run in order.
 * A 409 where the file is still the version the caller sent means only the branch moved: that is `unavailable` with a short
 * `retryAfterMs` (the caller saves again), not a `conflict`.
 *
 * The API's answers are untrusted: they are read up to a byte limit, JSON depth is capped before parsing, file content must
 * be strict base64 whose Git blob id matches the one reported, and the file size is capped like the local store's.
 * The token goes only in the `Authorization` header to the API's own origin; redirects to another origin are refused.
 */
export function createGitHubStore(options: GitHubStoreOptions): GitHubDocumentStore {
  const limits: GitHubLimits = { ...defaultGitHubLimits, ...options.limits };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`limits.${name} must be a positive integer`);
  }
  if (limits.maxFileBytes > inlineFileBytes) throw new RangeError("limits.maxFileBytes can't be over 1 MiB, the most the contents API returns inline");
  if (!ownerOrRepoName.test(options.owner) || options.owner === "." || options.owner === "..") throw new RangeError("owner is not a GitHub user or organization name");
  if (!ownerOrRepoName.test(options.repo) || options.repo === "." || options.repo === "..") throw new RangeError("repo is not a GitHub repository name");
  const branch = options.branch;
  const branchProblem = branchNameProblem(branch);
  if (branchProblem !== null) throw new RangeError(`branch ${branchProblem}`);
  const folderSegments = options.folder === undefined || options.folder === "" ? [] : segmentsOfDocumentId(options.folder);
  const base = new URL(options.apiBaseUrl ?? "https://api.github.com");
  if (base.protocol !== "https:" || base.username !== "" || base.password !== "" || base.search !== "" || base.hash !== "") {
    throw new RangeError("apiBaseUrl must be an https address with no credentials, query or fragment");
  }
  const basePath = base.pathname.replace(/\/+$/, "");
  const repositoryPath = `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}`;
  const schema = options.schema ?? defaultSchemaSpec;
  const now = options.now ?? Date.now;
  const author = authorOf(options.actor, options.authorEmail);
  const trailers = trailersOf(options.actor);
  const fetchOf = (): typeof fetch => {
    const given = options.fetch ?? globalThis.fetch;
    if (typeof given !== "function") throw new BackendError("unavailable", "there is no fetch function to call the GitHub API with");
    return given;
  };

  // Saves of one store run one after another, so two saves of the same document can't race each other into a false conflict.
  let lastSave: Promise<unknown> = Promise.resolve();
  function inSaveOrder<T>(task: () => Promise<T>): Promise<T> {
    const result = lastSave.then(task, task);
    lastSave = result.catch(() => undefined);
    return result;
  }

  /** Whether the last token used is a GitHub App installation's. */
  let isAppToken = false;
  async function tokenValue(): Promise<string> {
    let token: unknown;
    try {
      token = typeof options.token === "function" ? await options.token() : options.token;
    } catch {
      throw new BackendError("unauthorized", "the token function failed");
    }
    if (typeof token !== "string" || !tokenCharacters.test(token)) throw new BackendError("unauthorized", "there is no usable GitHub token");
    isAppToken = token.startsWith(appTokenPrefix);
    return token;
  }

  async function discard(response: Response): Promise<void> {
    try {
      await response.body?.cancel();
    } catch {
      // The body is dropped either way.
    }
  }

  /** The answer's body as text, never more than `maxBytes`: a longer one is cancelled as soon as it is seen to be longer. */
  async function readText(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await discard(response);
      throw badAnswer("too long");
    }
    const reader = response.body?.getReader();
    if (reader === undefined) return "";
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await untilAborted(reader.read(), signal);
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw badAnswer("too long");
        }
        chunks.push(value);
      }
    } catch (error) {
      if (isBackendError(error)) throw error;
      throw new BackendError("offline", "the connection to the GitHub API broke while reading an answer");
    }
    const whole = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      whole.set(chunk, at);
      at += chunk.byteLength;
    }
    return textDecoder.decode(whole);
  }

  function waitFor(headers: Headers): number {
    const retryAfter = Number(headers.get("retry-after"));
    if (headers.get("retry-after") !== null && Number.isFinite(retryAfter) && retryAfter >= 0) return Math.min(retryAfter * 1000, maxRetryAfterMs);
    const reset = Number(headers.get("x-ratelimit-reset"));
    if (headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset)) return Math.min(Math.max(reset * 1000 - now(), 0), maxRetryAfterMs);
    return defaultRetryAfterMs;
  }

  /** What a failed answer means, in the editor's terms. The message holds the status only: nothing the server said, and no token. */
  function errorFor(status: number, headers: Headers, message: string, isSave: boolean): BackendError {
    const isRateLimit =
      status === 429 ||
      (status === 403 && (headers.get("retry-after") !== null || headers.get("x-ratelimit-remaining") === "0" || /rate limit|abuse|secondary/i.test(message)));
    if (isRateLimit) return new BackendError("rate-limited", `the GitHub API's rate limit was reached (${status})`, { retryAfterMs: waitFor(headers) });
    switch (status) {
      case 401:
        return new BackendError("unauthorized", "GitHub refused the token (401)");
      case 403:
      case 451:
        return new BackendError("forbidden", `GitHub refused this token's access to the repository (${status})`);
      case 404:
      case 410:
        return new BackendError("not-found", "GitHub has no such repository, branch or file, or the token can't see it (404)");
      case 409:
        if (isSave && branchRule.test(message)) return new BackendError("forbidden", branchRuleProblem);
        return new BackendError("conflict", "the document changed since it was loaded (409)");
      case 413:
        return new BackendError("too-large", "GitHub refused the content as too large (413)");
      case 422:
        if (/no commits between/i.test(message)) return new BackendError("invalid", "the branch has no commits to propose (422)");
        return isSave && /sha|already exists/i.test(message)
          ? new BackendError("conflict", "the document changed since it was loaded (422)")
          : new BackendError("invalid", "GitHub refused the request as malformed (422)");
      default:
        break;
    }
    if (status >= 500) {
      const retry = headers.get("retry-after") === null ? {} : { retryAfterMs: waitFor(headers) };
      return new BackendError("unavailable", `the GitHub API can't serve this now (${status})`, retry);
    }
    return new BackendError("invalid", `GitHub refused the request (${status})`);
  }

  /** One API call: the token goes to the API's own origin only, and a redirect is followed only within that origin. */
  async function send(spec: RequestSpec): Promise<ApiAnswer> {
    const query = spec.query === undefined ? "" : `?${new URLSearchParams(spec.query).toString()}`;
    let url = new URL(`${base.origin}${basePath}${spec.path}${query}`);
    const body = spec.body === undefined ? undefined : JSON.stringify(spec.body);
    for (let hop = 0; ; hop++) {
      // The deadline covers the host's token function too: a token() that never returns fails this call as `offline`.
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), limits.requestTimeoutMs);
      try {
        const token = await untilAborted(tokenValue(), timeout.signal);
        let response: Response;
        try {
          response = await untilAborted(
            fetchOf()(url.toString(), {
              method: spec.method,
              headers: {
                Accept: "application/vnd.github+json",
                Authorization: `Bearer ${token}`,
                "X-GitHub-Api-Version": "2022-11-28",
                ...(body === undefined ? {} : { "Content-Type": "application/json" }),
              },
              ...(body === undefined ? {} : { body }),
              redirect: "manual",
              credentials: "omit",
              cache: "no-store",
              referrerPolicy: "no-referrer",
              signal: timeout.signal,
            }),
            timeout.signal,
          );
        } catch (error) {
          if (isBackendError(error)) throw error;
          throw new BackendError("offline", "the GitHub API can't be reached");
        }

        const isRedirect = response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);
        if (isRedirect) {
          const location = response.headers.get("location");
          await discard(response);
          const isRepeatable = spec.method === "GET" || response.status === 307 || response.status === 308;
          let target: URL | undefined;
          try {
            target = location === null ? undefined : new URL(location, url);
          } catch {
            target = undefined;
          }
          if (target === undefined || target.origin !== base.origin || !isRepeatable) {
            throw new BackendError("unavailable", "the GitHub API redirected somewhere it won't follow (another host, or a redirect that can't be repeated)");
          }
          if (hop >= maxRedirects) throw new BackendError("unavailable", "the GitHub API redirected too many times");
          url = target;
          continue;
        }

        if (response.status >= 200 && response.status < 300) return { status: response.status, json: parseJson(await readText(response, limits.maxResponseBytes, timeout.signal)) };
        let message = "";
        try {
          const parsed = parseJson(await readText(response, maxErrorBodyBytes, timeout.signal));
          const text = isRecord(parsed) ? field(parsed, "message") : undefined;
          if (typeof text === "string") message = text.slice(0, 500);
          // For a pull request the message is only "Validation Failed", and the reason is in the list.
          const reasons = isRecord(parsed) && spec.method === "POST" ? field(parsed, "errors") : undefined;
          for (const reason of Array.isArray(reasons) ? (reasons.slice(0, 10) as unknown[]) : []) {
            const why = isRecord(reason) ? field(reason, "message") : undefined;
            if (typeof why === "string") message += ` ${why.slice(0, 500)}`;
          }
        } catch {
          // The status says enough.
        }
        if (response.status === 404 && spec.allowsNotFound === true) return { status: 404, json: undefined };
        const isNothingToPropose = /no commits between/i.test(message);
        if (spec.refusedBecause !== undefined && (response.status === 409 || response.status === 422) && !isNothingToPropose) {
          throw new BackendError("invalid", `${spec.refusedBecause} (${response.status})`);
        }
        throw errorFor(response.status, response.headers, message, spec.method === "PUT");
      } finally {
        clearTimeout(timer);
      }
    }
  }

  const refOf = (name: string): string => encodedPath(name.split("/"));

  /** Tells a missing file from a missing repository or branch: both are a 404 for the file. Asked each time, so a deleted branch is seen. */
  async function assertBranchReachable(): Promise<void> {
    await send({ method: "GET", path: `${repositoryPath}/branches/${refOf(branch)}` });
  }

  function filePath(documentId: string): { readonly segments: readonly string[]; readonly path: string } {
    const segments = segmentsOfDocumentId(documentId);
    const parts = [...folderSegments, ...segments.slice(0, -1), `${segments[segments.length - 1]}.md`];
    return { segments: parts, path: `${repositoryPath}/contents/${encodedPath(parts)}` };
  }

  /** The file at a branch or commit, or null when it isn't there. Refuses anything but a regular file within the size cap. */
  async function readFile(path: string, ref: string): Promise<FileAtRef | null> {
    const answer = await send({ method: "GET", path, query: { ref }, allowsNotFound: true });
    if (answer.status === 404) return null;
    const json = answer.json;
    if (Array.isArray(json)) throw new BackendError("invalid", "a document path is a folder");
    if (!isRecord(json)) throw badAnswer("not a file");
    const type = field(json, "type");
    if (type !== "file") throw new BackendError("invalid", "a document path is not a regular file");
    return fileOfAnswer(json);
  }

  /** The bytes of a contents or blobs answer: strict base64 of the size reported, whose Git blob id is the one reported. */
  async function fileOfAnswer(json: Record<string, unknown>): Promise<FileAtRef> {
    const sha = field(json, "sha");
    const size = field(json, "size");
    const encoding = field(json, "encoding");
    const content = field(json, "content");
    if (typeof sha !== "string" || !objectId.test(sha)) throw badAnswer("no file id");
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw badAnswer("no file size");
    if (size > limits.maxFileBytes) throw new BackendError("too-large", `a document file is over ${limits.maxFileBytes} bytes`);
    if (encoding !== "base64" || typeof content !== "string") throw badAnswer("no inline content");
    const longestEncoding = Math.ceil(limits.maxFileBytes / 3) * 4;
    if (content.length > longestEncoding + Math.ceil(longestEncoding / 60) + 16) throw badAnswer("more content than the size says");
    const bytes = bytesOfBase64(content);
    if (bytes.length !== size) throw badAnswer("content and size differ");
    if ((await blobIdOf(bytes)) !== sha) throw badAnswer("content and file id differ");
    return { sha, bytes };
  }

  // The texts of files this store loaded or saved, newest last: the base of a later merge.
  const knownFiles = new Map<string, Uint8Array>();
  function remember(documentId: string, version: string, bytes: Uint8Array): void {
    const key = `${documentId}\0${version}`;
    knownFiles.delete(key);
    knownFiles.set(key, bytes);
    if (knownFiles.size > maxKnownFiles) knownFiles.delete(knownFiles.keys().next().value!);
  }

  /**
   * The file a merge starts from: the blob `version` names, from the texts this store loaded or saved, else from the blobs
   * API. Null when it isn't there or is over the file size cap. Any blob of the repository can be named, but the token
   * can read those anyway, and a merge only takes blocks from the editor's side and from the file as it is now.
   */
  async function baseOf(documentId: string, version: string): Promise<Uint8Array | null> {
    const known = knownFiles.get(`${documentId}\0${version}`);
    if (known !== undefined) return known;
    if (!objectId.test(version)) return null;
    let file: FileAtRef;
    try {
      const answer = await send({ method: "GET", path: `${repositoryPath}/git/blobs/${version}`, allowsNotFound: true });
      if (answer.status === 404) return null;
      if (!isRecord(answer.json)) throw badAnswer("not a blob");
      file = await fileOfAnswer(answer.json);
    } catch (error) {
      // GitHub answers 422 for an id that names no blob; a blob over the size cap is no base either.
      if (isBackendError(error) && (error.kind === "invalid" || error.kind === "too-large")) return null;
      throw error;
    }
    return file.sha === version ? file.bytes : null;
  }

  const readOptions: MarkdownFileReadOptions = {
    schema,
    maxLength: limits.maxFileBytes,
    maxWork: limits.maxMarkdownWork,
    ...(options.keepReviewMarks !== undefined ? { keepReviewMarks: options.keepReviewMarks } : {}),
  };

  function parse(bytes: Uint8Array): Doc {
    return readMarkdownFile(textDecoder.decode(bytes), readOptions).doc;
  }

  let knownAccess: { readonly isReadOnly: boolean; readonly until: number } | undefined;
  function rememberAccess(isReadOnly: boolean): void {
    knownAccess = { isReadOnly, until: now() + accessKnownForMs };
  }

  /**
   * True only when GitHub says so: the repository is archived, or the token's user can read but not push. The answer
   * says what the user may do, not what the token was granted, so a token with less than that is only found out by a
   * refused save. When it can't be asked, or takes too long to answer, the document opens for editing and a save says what is wrong.
   */
  async function isRepositoryReadOnly(): Promise<boolean> {
    if (knownAccess !== undefined && now() < knownAccess.until) return knownAccess.isReadOnly;
    const before = knownAccess;
    const assumed = { isReadOnly: false, until: now() + accessKnownForMs };
    // A save refused in the meantime says more than this answer, so that is kept.
    const isStillOpen = (): boolean => knownAccess === before || knownAccess === assumed;
    const asked = askWhetherReadOnly().then(
      (isReadOnly) => {
        if (isStillOpen()) rememberAccess(isReadOnly);
      },
      () => {
        if (isStillOpen()) knownAccess = assumed;
      },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([asked, new Promise<void>((resolve) => (timer = setTimeout(resolve, accessWaitMs)))]);
    clearTimeout(timer);
    // No answer yet: the next load doesn't wait again, and uses the answer if it came after all.
    if (knownAccess === before) knownAccess = assumed;
    return knownAccess!.isReadOnly;
  }

  async function askWhetherReadOnly(): Promise<boolean> {
    const { json } = await send({ method: "GET", path: repositoryPath });
    if (!isRecord(json)) return false;
    const permissions = field(json, "permissions");
    // For an app's token GitHub can list every permission as false, so `push: false` alone says nothing.
    const isReader = isRecord(permissions) && field(permissions, "pull") === true && field(permissions, "push") === false;
    return field(json, "archived") === true || (isReader && !isAppToken);
  }

  async function load(documentId: string): Promise<LoadedDocument | null> {
    const { path } = filePath(documentId);
    const [file, isReadOnly] = await Promise.all([readFile(path, branch), isRepositoryReadOnly()]);
    if (file === null) {
      await assertBranchReachable();
      return null;
    }
    const doc = parse(file.bytes);
    remember(documentId, file.sha, file.bytes);
    return { doc, version: file.sha, ...(isReadOnly ? { isReadOnly } : {}) };
  }

  interface SaveOptions {
    readonly subject?: string;
    /** The document replaces the file's content: a restore, which must not merge. */
    readonly replaces?: boolean;
  }

  /** Merges the editor's document into the file as it is now, or null when it can't be done (see `GitHubDocumentStore.save`). */
  async function mergeOutsideChanges(documentId: string, baseVersion: string, ours: Doc, current: FileAtRef): Promise<SaveMerge | null> {
    const base = await baseOf(documentId, baseVersion);
    if (base === null) return null;
    return mergeIntoFile(textDecoder.decode(base), ours, textDecoder.decode(current.bytes), readOptions);
  }

  async function write(documentId: string, ours: Doc, baseVersion: string | null, saveOptions: SaveOptions = {}): Promise<GitSaveResult> {
    const { path } = filePath(documentId);
    const existing = await readFile(path, branch);
    if (baseVersion === null) {
      if (existing !== null) throw new BackendError("conflict", "the document already exists");
    } else if (existing === null) {
      throw new BackendError("not-found", "the document doesn't exist");
    }

    let doc = ours;
    let merge: SaveMerge | undefined;
    if (baseVersion !== null && existing !== null && existing.sha !== baseVersion) {
      if (options.mergeOutsideEdits !== true) throw new BackendError("conflict", "the document changed since it was loaded");
      const merged = saveOptions.replaces === true ? null : await mergeOutsideChanges(documentId, baseVersion, ours, existing);
      if (merged === null) throw new BackendError("conflict", "the document changed since it was loaded");
      if (merged.conflicts.length > 0 && options.blockConflicts !== "keep-both") {
        throw new BackendError("conflict", `the document changed since it was loaded, and ${merged.conflicts.length} blocks were changed on both sides`);
      }
      doc = merged.doc;
      merge = merged;
    }

    const existingText = existing === null ? "" : textDecoder.decode(existing.bytes);
    const bytes = textEncoder.encode(writeMarkdownFile(doc, existingText, readOptions).text);
    if (bytes.length > limits.maxFileBytes) throw new BackendError("too-large", `the document is over ${limits.maxFileBytes} bytes as Markdown`);
    if (existing !== null && bytes.length === existing.bytes.length && (await blobIdOf(bytes)) === existing.sha) {
      return { version: existing.sha, ...(merge ? { merge } : {}) };
    }

    const verb = existing === null ? "Create" : merge ? "Merge outside changes into" : existingText.includes("<!-- b:") ? "Update" : "Add block ids to";
    const message = `${saveOptions.subject ?? singleLine(`${verb} ${documentId}`)}\n\n${trailers}`;
    // GitHub checks `sha` against the file's current id and answers 409 when it moved, so the check and the commit are one step.
    let answer: ApiAnswer;
    try {
      answer = await send({
        method: "PUT",
        path,
        body: { message, content: base64Of(bytes), branch, author: { name: author.name, email: author.email }, ...(existing === null ? {} : { sha: existing.sha }) },
      });
    } catch (error) {
      // Refused by a rule of the branch, the user may still write to the repository: the next save finds out again.
      if (isBackendError(error) && error.kind === "forbidden" && error.message !== branchRuleProblem) rememberAccess(true);
      if (!(isBackendError(error) && error.kind === "conflict")) throw error;
      // GitHub also answers 409 when only the branch moved (a commit to another file). If this file is as it was, the save wasn't
      // in conflict: it is `unavailable` with a short wait, and the caller sends it again. The store doesn't retry by itself.
      const current = await readFile(path, branch);
      if (current === null && existing === null) await assertBranchReachable();
      if ((current?.sha ?? null) === (existing?.sha ?? null)) {
        throw new BackendError("unavailable", "the branch moved while saving; the document is unchanged, so saving again should work", { retryAfterMs: branchMovedRetryMs });
      }
      throw error;
    }
    const saved = isRecord(answer.json) ? field(answer.json, "content") : undefined;
    const version = isRecord(saved) ? field(saved, "sha") : undefined;
    if (typeof version !== "string" || !objectId.test(version)) throw badAnswer("no file id after the save");
    if ((await blobIdOf(bytes)) === version) remember(documentId, version, bytes);
    return { version, ...(merge ? { merge } : {}) };
  }

  async function loadAt(documentId: string, commit: string): Promise<LoadedDocument | null> {
    if (typeof commit !== "string" || !objectId.test(commit)) throw new BackendError("invalid", "a commit is a full lowercase hexadecimal commit id");
    const { path } = filePath(documentId);
    const file = await readFile(path, commit);
    return file === null ? null : { doc: parse(file.bytes), version: file.sha };
  }

  async function listHistory(documentId: string, listOptions: { readonly limit?: number } = {}): Promise<readonly GitHistoryEntry[]> {
    const requested = Math.trunc(listOptions.limit ?? 30);
    if (!Number.isFinite(requested)) throw new BackendError("invalid", "limit must be a number");
    const limit = Math.min(Math.max(requested, 1), maxHistoryEntries);
    const { segments } = filePath(documentId);
    const answer = await send({
      method: "GET",
      path: `${repositoryPath}/commits`,
      query: { sha: branch, path: segments.join("/"), per_page: String(limit) },
    });
    if (!Array.isArray(answer.json)) throw badAnswer("no list of commits");
    const entries: GitHistoryEntry[] = [];
    for (const item of answer.json.slice(0, limit) as unknown[]) {
      if (!isRecord(item)) continue;
      const commit = field(item, "sha");
      const details = field(item, "commit");
      if (typeof commit !== "string" || !objectId.test(commit) || !isRecord(details)) continue;
      const message = field(details, "message");
      if (typeof message !== "string") continue;
      const named = field(details, "author");
      const authorFields = isRecord(named) ? named : {};
      const text = (name: string): string => {
        const value = field(authorFields, name);
        return typeof value === "string" ? value.slice(0, 200) : "";
      };
      const actor = actorFromMessage(message);
      entries.push({
        commit,
        authorName: text("name"),
        authorEmail: text("email"),
        date: text("date"),
        subject: message.trim().split("\n", 1)[0]?.slice(0, 200) ?? "",
        ...(actor ? { actor } : {}),
      });
    }
    return entries;
  }

  async function listDocuments(): Promise<{ readonly documentIds: readonly string[]; readonly isTruncated: boolean }> {
    const answer = await send({ method: "GET", path: `${repositoryPath}/git/trees/${refOf(branch)}`, query: { recursive: "1" } });
    const tree = isRecord(answer.json) ? field(answer.json, "tree") : undefined;
    if (!Array.isArray(tree)) throw badAnswer("no file tree");
    const prefix = folderSegments.length === 0 ? "" : `${folderSegments.join("/")}/`;
    const documentIds: string[] = [];
    let isTruncated = isRecord(answer.json) && field(answer.json, "truncated") === true;
    for (const entry of tree as unknown[]) {
      if (!isRecord(entry)) continue;
      const path = field(entry, "path");
      const mode = field(entry, "mode");
      if (field(entry, "type") !== "blob" || typeof path !== "string" || (mode !== "100644" && mode !== "100755")) continue;
      if (!path.startsWith(prefix) || !path.endsWith(".md")) continue;
      const documentId = path.slice(prefix.length, path.length - 3);
      try {
        segmentsOfDocumentId(documentId);
      } catch {
        continue;
      }
      if (documentIds.length >= limits.maxListedDocuments) {
        isTruncated = true;
        break;
      }
      documentIds.push(documentId);
    }
    return { documentIds, isTruncated };
  }

  async function create(doc: Doc): Promise<{ readonly documentId: string; readonly version: string }> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const documentId = `draft-${hexOf(globalThis.crypto.getRandomValues(new Uint8Array(6)))}`;
      try {
        return { documentId, ...(await write(documentId, doc, null)) };
      } catch (error) {
        if (!(isBackendError(error) && error.kind === "conflict")) throw error;
      }
    }
    throw new BackendError("unavailable", "no free draft id after 5 tries");
  }

  /** The commit a branch is at, or null when there is no such branch. */
  async function commitOfBranch(name: string): Promise<string | null> {
    const answer = await send({ method: "GET", path: `${repositoryPath}/git/ref/heads/${refOf(name)}`, allowsNotFound: true, refusedBecause: "the repository has no commits yet, so it has no branch to use" });
    if (answer.status === 404) return null;
    const target = isRecord(answer.json) ? field(answer.json, "object") : undefined;
    const commit = isRecord(target) ? field(target, "sha") : undefined;
    if (typeof commit !== "string" || !objectId.test(commit)) throw badAnswer("no commit for a branch");
    return commit;
  }

  function assertOtherBranch(name: string): void {
    const problem = branchNameProblem(name);
    if (problem !== null) throw new BackendError("invalid", `the other branch's name ${problem}`);
    if (name === branch) throw new BackendError("invalid", "the other branch is the store's own");
  }

  /** The id of the document's file in a commit, or null when it has none. */
  async function fileIdAt(path: string, commit: string): Promise<unknown> {
    const { json } = await send({ method: "GET", path, query: { ref: commit }, allowsNotFound: true });
    return isRecord(json) ? field(json, "sha") : null;
  }

  /** The newest commit up to `newest` in which the document is at `version`, or `newest` when none is found. */
  async function commitWithVersion(newest: string, { documentId, version }: { readonly documentId: string; readonly version: string }): Promise<string> {
    const { segments, path } = filePath(documentId);
    if ((await fileIdAt(path, newest)) === version) return newest;
    const { json } = await send({ method: "GET", path: `${repositoryPath}/commits`, query: { sha: newest, path: segments.join("/"), per_page: String(maxHistoryEntries) } });
    if (!Array.isArray(json)) throw badAnswer("no list of commits");
    for (const item of json.slice(0, maxHistoryEntries) as unknown[]) {
      const commit = isRecord(item) ? field(item, "sha") : undefined;
      if (typeof commit === "string" && objectId.test(commit) && commit !== newest && (await fileIdAt(path, commit)) === version) return commit;
    }
    return newest;
  }

  async function startBranch(from: string, opened?: { readonly documentId: string; readonly version: string }): Promise<{ readonly isNew: boolean }> {
    assertOtherBranch(from);
    if ((await commitOfBranch(branch)) !== null) return { isNew: false };
    const newest = await commitOfBranch(from);
    if (newest === null) throw new BackendError("not-found", "GitHub has no branch to start from by that name, or the token can't see it (404)");
    const commit = opened ? await commitWithVersion(newest, opened) : newest;
    try {
      await send({ method: "POST", path: `${repositoryPath}/git/refs`, body: { ref: `refs/heads/${branch}`, sha: commit }, refusedBecause: "GitHub didn't make the branch: a branch with the name of one of its folders may exist, or a rule of the repository forbids it" });
    } catch (error) {
      // Refused because someone made it meanwhile, or made by a request whose answer was lost.
      if (isBackendError(error) && error.kind === "invalid" && (await commitOfBranch(branch)) !== null) return { isNew: false };
      throw error;
    }
    return { isNew: true };
  }

  function pullRequestOf(item: unknown): Omit<GitHubPullRequest, "isNew"> | null {
    if (!isRecord(item)) return null;
    const number = field(item, "number");
    const url = field(item, "html_url");
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) return null;
    if (typeof url !== "string" || url.length > 2000 || !URL.canParse(url) || new URL(url).protocol !== "https:") return null;
    return { number, url };
  }

  /** The open pull request from the store's branch into `into`, or null. */
  async function openPullRequestInto(into: string): Promise<GitHubPullRequest | null> {
    const answer = await send({ method: "GET", path: `${repositoryPath}/pulls`, query: { state: "open", head: `${options.owner}:${branch}`, base: into } });
    if (!Array.isArray(answer.json)) throw badAnswer("no list of pull requests");
    for (const item of answer.json as unknown[]) {
      if (!isRecord(item) || field(item, "state") !== "open") continue;
      // GitHub lists every pull request when it can't use the filter, and a fork can have a branch of the same name.
      const [head, target] = [field(item, "head"), field(item, "base")];
      if (!isRecord(head) || !isRecord(target) || field(head, "ref") !== branch || field(target, "ref") !== into) continue;
      const [headRepository, targetRepository] = [field(head, "repo"), field(target, "repo")];
      if (!isRecord(headRepository) || !isRecord(targetRepository) || field(headRepository, "id") !== field(targetRepository, "id")) continue;
      const found = pullRequestOf(item);
      if (found) return { ...found, isNew: false };
    }
    return null;
  }

  async function openPullRequest(into: string, text: { readonly title: string; readonly body?: string }): Promise<GitHubPullRequest> {
    assertOtherBranch(into);
    const title = text.title.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    if (title === "") throw new BackendError("invalid", "a pull request needs a title");
    if ([...title].length > maxPullRequestTitle) throw new BackendError("too-large", `the title is over ${maxPullRequestTitle} characters`);
    const body = text.body ?? "";
    if (body.length > maxPullRequestBody) throw new BackendError("too-large", `the text is over ${maxPullRequestBody} characters`);
    const open = await openPullRequestInto(into);
    if (open) return open;
    let answer: ApiAnswer;
    try {
      answer = await send({ method: "POST", path: `${repositoryPath}/pulls`, body: { title, body, head: branch, base: into }, refusedBecause: "GitHub didn't open the pull request: a branch it names may be missing, or a rule of the repository forbids it" });
    } catch (error) {
      // Refused because someone opened it meanwhile, or opened by a request whose answer was lost.
      const opened = isBackendError(error) && error.kind === "invalid" ? await openPullRequestInto(into) : null;
      if (opened) return opened;
      throw error;
    }
    const made = pullRequestOf(answer.json);
    if (!made) throw badAnswer("no pull request after opening it");
    return { ...made, isNew: true };
  }

  /** Every failure leaves as a BackendError, never as a raw runtime or parser error. */
  async function asBackendError<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await task();
    } catch (error) {
      if (isBackendError(error)) throw error;
      throw new BackendError("unavailable", "the GitHub store failed unexpectedly");
    }
  }

  return {
    load: (documentId) => asBackendError(() => load(documentId)),
    save: (documentId, doc, baseVersion) => asBackendError(() => inSaveOrder(() => write(documentId, doc, baseVersion))),
    create: (doc) => asBackendError(() => inSaveOrder(() => create(doc))),
    listDocuments: () => asBackendError(listDocuments),
    listHistory: (documentId, listOptions) => asBackendError(() => listHistory(documentId, listOptions)),
    loadAt: (documentId, commit) => asBackendError(() => loadAt(documentId, commit)),
    restore: (documentId, commit, baseVersion) =>
      asBackendError(() =>
        inSaveOrder(async () => {
          const old = await loadAt(documentId, commit);
          if (old === null) throw new BackendError("not-found", "the commit has no such document");
          return write(documentId, old.doc, baseVersion, { subject: singleLine(`Restore ${documentId} to ${commit.slice(0, 8)}`), replaces: true });
        }),
      ),
    startBranch: (from, opened) => asBackendError(() => inSaveOrder(() => startBranch(from, opened))),
    openPullRequest: (into, text) => asBackendError(() => inSaveOrder(() => openPullRequest(into, text))),
  };
}
