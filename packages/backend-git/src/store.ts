import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { BackendError, isBackendError, type DocumentStore, type LoadedDocument } from "@molat/backend";
import { defaultSchemaSpec, type Actor, type Block, type Doc, type SchemaSpec } from "@molat/engine";
import { fromMarkdown, toMarkdown } from "@molat/format";
import { actorFromMessage, authorOf, singleLine, trailersOf } from "./commit-message.ts";
import { leadingPartOf } from "./front-matter.ts";
import { backendErrorForGit, GitFailure, runGit } from "./git.ts";
import { assertPlainPath, locateDocument, resolveWorkspaceFolder, segmentsOfDocumentId, temporaryPrefix, type DocumentLocation } from "./paths.ts";

/** What a workspace may hold. Past a limit, saves reject with `too-large`; files over `maxFileBytes` also don't load. */
export interface GitLimits {
  /** The largest document file, in bytes. */
  readonly maxFileBytes: number;
  /** The most files in the workspace (tracked, plus untracked and not ignored). */
  readonly maxFiles: number;
  /** The most bytes in all those files together. */
  readonly maxTotalBytes: number;
  /** How long one git command may run, in milliseconds. */
  readonly gitTimeoutMs: number;
}

export const defaultGitLimits: GitLimits = {
  maxFileBytes: 256 * 1024,
  maxFiles: 10_000,
  maxTotalBytes: 256 * 1024 * 1024,
  gitTimeoutMs: 30_000,
};

export interface GitDocumentStoreOptions {
  /** The workspace folder: a Git working tree, or a folder inside one. */
  readonly root: string;
  /** Who saves are by: the commit author. A store is one actor; make another store for another actor. */
  readonly actor: Actor;
  /** A real address for a commit author. Without it the address is on `molat.invalid`, which can't receive mail. */
  readonly authorEmail?: (actor: Actor) => string | undefined;
  /** The git program. Default `git`, found on PATH. */
  readonly gitPath?: string;
  readonly limits?: Partial<GitLimits>;
  /** The schema files are read against. Default: the engine's default schema. */
  readonly schema?: SchemaSpec;
  /**
   * Keep comment anchors and suggestions when reading a file. Default false: a file from a repo is untrusted input,
   * so those marks are dropped (the text stays), and a document with pending suggestions loses them on its next save.
   */
  readonly keepReviewMarks?: boolean;
}

/** One commit that touched a document. */
export interface GitHistoryEntry {
  /** The full commit id. Pass it to `loadAt` or `restore`. */
  readonly commit: string;
  readonly authorName: string;
  readonly authorEmail: string;
  /** Author date, ISO 8601. */
  readonly date: string;
  readonly subject: string;
  /** Who made the change, when the commit was made by this store (from its `Molat-Actor`, `Model` and `Run-Id` trailers). */
  readonly actor?: Actor;
}

/** A DocumentStore that also reads a document's history and restores an old version as a new commit. */
export interface GitDocumentStore extends DocumentStore {
  /** The commits that touched the document, newest first. Default 50, at most 500. A document with no commits has none. */
  listHistory(documentId: string, options?: { readonly limit?: number }): Promise<readonly GitHistoryEntry[]>;
  /** The document as committed in `commit`, or null when that commit has no such file. The version is that file's version. */
  loadAt(documentId: string, commit: string): Promise<LoadedDocument | null>;
  /** Saves the document as it was in `commit` on top of `baseVersion`, as one new commit. `baseVersion: null` re-creates a deleted document. */
  restore(documentId: string, commit: string, baseVersion: string | null): Promise<{ readonly version: string }>;
}

const maxGitOutputBytes = 16 * 1024 * 1024;
const maxHistoryEntries = 500;
const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function versionOfBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// One save at a time per workspace in this process, so the version check and the write are one step.
// Other processes are kept apart only by git's own index lock.
const queues = new Map<string, Promise<unknown>>();

function inOrder<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

function backendErrorForFile(error: unknown): BackendError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "ELOOP") return new BackendError("forbidden", `the file system refused access (${code})`);
  if (code === "ENAMETOOLONG") return new BackendError("invalid", "a document path is too long");
  if (code === "ENOSPC" || code === "EDQUOT") return new BackendError("unavailable", `the disk is full (${code})`);
  return new BackendError("unavailable", `the file system failed${typeof code === "string" ? ` (${code})` : ""}`);
}

/**
 * The Markdown reader leaves out an attr that equals the schema's default, so a level 1 heading comes back without
 * `level`, which the writer then can't write as `# `. Giving every heading its level keeps the file as it was.
 * Depth is already capped by the reader (200 levels), so this recursion is bounded.
 */
function withHeadingLevels(blocks: readonly Block[]): readonly Block[] {
  return blocks.map((block) => {
    const children = block.children === undefined ? undefined : withHeadingLevels(block.children);
    const needsLevel = block.type === "heading" && block.attrs?.level === undefined;
    if (children === undefined && !needsLevel) return block;
    return {
      ...block,
      ...(needsLevel ? { attrs: { ...block.attrs, level: 1 } } : {}),
      ...(children === undefined ? {} : { children }),
    };
  });
}

/** Every failure leaves as a BackendError, never as a raw git, file system or parser error. */
async function asBackendError<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (isBackendError(error)) throw error;
    if (error instanceof GitFailure) throw backendErrorForGit(error);
    throw backendErrorForFile(error);
  }
}

interface Workspace {
  readonly root: string;
}

/**
 * A DocumentStore over a Git working tree, with the `git` command line. A document id is a path without `.md`:
 * "notes/ideas" is `notes/ideas.md`. The file holds Molat Markdown with block ids; front matter is kept as it is.
 * A save is one commit by the store's actor. A document's version is the SHA-256 of its file, so edits made outside
 * the editor (Obsidian, a pull) change it and the next save is a `conflict`.
 *
 * Files and ids are untrusted: ids can't leave the workspace or pass a symbolic link, files are size-capped and
 * read with the Markdown reader's own caps, and the workspace's file count and total bytes are capped.
 */
export function createGitDocumentStore(options: GitDocumentStoreOptions): GitDocumentStore {
  const limits: GitLimits = { ...defaultGitLimits, ...options.limits };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`limits.${name} must be a positive integer`);
  }
  const schema = options.schema ?? defaultSchemaSpec;
  const gitPath = options.gitPath ?? "git";
  const author = authorOf(options.actor, options.authorEmail);
  const trailers = trailersOf(options.actor);
  const commitEnvironment = {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email,
  };

  let workspaceOpening: Promise<Workspace> | undefined;
  const workspace = (): Promise<Workspace> => {
    workspaceOpening ??= (async () => {
      const root = await resolveWorkspaceFolder(options.root);
      const inside = (await git(root, ["rev-parse", "--is-inside-work-tree"])).toString("utf8").trim();
      if (inside !== "true") throw new BackendError("unavailable", "the workspace folder is not inside a Git working tree");
      return { root };
    })().catch((error: unknown) => {
      workspaceOpening = undefined;
      throw error;
    });
    return workspaceOpening;
  };

  const git = (cwd: string, args: readonly string[], environment?: Record<string, string>): Promise<Buffer> =>
    runGit(args, { cwd, gitPath, timeoutMs: limits.gitTimeoutMs, maxOutputBytes: maxGitOutputBytes, ...(environment ? { environment } : {}) });

  /** The file's bytes, or null when it doesn't exist. Refuses links, other kinds of file and files over the cap. */
  async function readFileCapped(location: DocumentLocation): Promise<Buffer | null> {
    let handle: FileHandle;
    try {
      handle = await open(location.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new BackendError("invalid", "a document path is not a regular file");
      if (info.size > limits.maxFileBytes) throw new BackendError("too-large", `a document file is over ${limits.maxFileBytes} bytes`);
      const buffer = Buffer.allocUnsafe(info.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > limits.maxFileBytes) throw new BackendError("too-large", `a document file is over ${limits.maxFileBytes} bytes`);
      return buffer.subarray(0, length);
    } finally {
      await handle.close();
    }
  }

  function parse(bytes: Buffer): { readonly doc: Doc; readonly leading: string } {
    const text = bytes.toString("utf8");
    const leading = leadingPartOf(text);
    const result = fromMarkdown(text.slice(leading.length), schema, {
      maxLength: limits.maxFileBytes,
      ...(options.keepReviewMarks === true ? { keepReviewMarks: true } : {}),
    });
    if (!result.ok) {
      const kind = result.error.code === "too_large" ? "too-large" : "invalid";
      throw new BackendError(kind, `the document file can't be read as Molat Markdown (${result.error.code})`);
    }
    return { doc: { blocks: withHeadingLevels(result.value.blocks) }, leading };
  }

  async function locate(documentId: string): Promise<{ readonly root: string; readonly location: DocumentLocation }> {
    const segments = segmentsOfDocumentId(documentId);
    const { root } = await workspace();
    const location = locateDocument(root, segments);
    await assertPlainPath(root, location);
    return { root, location };
  }

  async function load(documentId: string): Promise<LoadedDocument | null> {
    const { location } = await locate(documentId);
    const bytes = await readFileCapped(location);
    if (bytes === null) return null;
    return { doc: parse(bytes).doc, version: versionOfBytes(bytes) };
  }

  /** Refuses a write that would take the workspace past its file count or total size. */
  async function assertRoomFor(root: string, location: DocumentLocation, oldSize: number | null, newSize: number): Promise<void> {
    const listing = await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    const paths = listing.toString("utf8").split("\0").filter((path) => path !== "");
    const isNewFile = oldSize === null && !paths.includes(location.relative);
    if (paths.length + (isNewFile ? 1 : 0) > limits.maxFiles) throw new BackendError("too-large", `the workspace is limited to ${limits.maxFiles} files`);
    let total = 0;
    for (let start = 0; start < paths.length; start += 64) {
      const sizes = await Promise.all(
        paths.slice(start, start + 64).map(async (path) => {
          try {
            const info = await lstat(join(root, path));
            return info.isFile() ? info.size : 0;
          } catch {
            return 0;
          }
        }),
      );
      for (const size of sizes) total += size;
    }
    if (total - (oldSize ?? 0) + newSize > limits.maxTotalBytes) throw new BackendError("too-large", `the workspace is limited to ${limits.maxTotalBytes} bytes of files`);
  }

  async function replaceFile(location: DocumentLocation, bytes: Buffer): Promise<void> {
    const temporary = join(location.directory, `${temporaryPrefix}${randomBytes(6).toString("hex")}.tmp`);
    try {
      const handle = await open(temporary, "wx", 0o644);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, location.absolute);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  interface SaveOptions {
    readonly subject?: string;
  }

  async function write(documentId: string, doc: Doc, baseVersion: string | null, saveOptions: SaveOptions = {}): Promise<{ readonly version: string }> {
    const { root, location } = await locate(documentId);
    return inOrder(root, async () => {
      const existing = await readFileCapped(location);
      if (baseVersion === null) {
        if (existing !== null) throw new BackendError("conflict", "the document already exists");
      } else if (existing === null) {
        throw new BackendError("not-found", "the document doesn't exist");
      } else if (versionOfBytes(existing) !== baseVersion) {
        throw new BackendError("conflict", "the document changed since it was loaded");
      }

      let markdown: string;
      try {
        markdown = toMarkdown(doc, { ids: true });
      } catch {
        throw new BackendError("invalid", "the document can't be written as Markdown");
      }
      const existingText = existing === null ? "" : existing.toString("utf8");
      const bytes = Buffer.from(leadingPartOf(existingText) + markdown, "utf8");
      if (bytes.length > limits.maxFileBytes) throw new BackendError("too-large", `the document is over ${limits.maxFileBytes} bytes as Markdown`);
      if (existing !== null && bytes.equals(existing)) return { version: versionOfBytes(existing) };

      await assertRoomFor(root, location, existing?.length ?? null, bytes.length);
      await mkdir(location.directory, { recursive: true });
      await assertPlainPath(root, location);
      await replaceFile(location, bytes);

      const verb = existing === null ? "Create" : existingText.includes("<!-- b:") ? "Update" : "Add block ids to";
      const subject = saveOptions.subject ?? singleLine(`${verb} ${documentId}`);
      try {
        await git(root, ["add", "--", location.relative]);
        await git(
          root,
          ["commit", "--quiet", "--no-verify", "--no-gpg-sign", "--no-edit", "-m", subject, "-m", trailers, "--only", "--", location.relative],
          commitEnvironment,
        );
      } catch (error) {
        await undoWrite(root, location, existing);
        throw error;
      }
      return { version: versionOfBytes(bytes) };
    });
  }

  /** Puts the file and the index back as they were after a failed commit. Best effort: the error that follows is the one that matters. */
  async function undoWrite(root: string, location: DocumentLocation, before: Buffer | null): Promise<void> {
    try {
      if (before === null) {
        await unlink(location.absolute).catch(() => undefined);
        await git(root, ["rm", "--cached", "--quiet", "--ignore-unmatch", "--", location.relative]);
      } else {
        await replaceFile(location, before);
        await git(root, ["reset", "--quiet", "--", location.relative]);
      }
    } catch {
      // Nothing more can be done here.
    }
  }

  async function loadAt(documentId: string, commit: string): Promise<LoadedDocument | null> {
    if (typeof commit !== "string" || !commitId.test(commit)) throw new BackendError("invalid", "a commit is a full lowercase hexadecimal commit id");
    const { root, location } = await locate(documentId);
    const object = `${commit}:./${location.relative}`;
    let size: number;
    try {
      size = Number((await git(root, ["cat-file", "-s", object])).toString("utf8").trim());
    } catch (error) {
      // The commit or the path isn't there.
      if (error instanceof GitFailure && error.reason === "exit" && error.exitCode === 128) return null;
      throw error;
    }
    if (!Number.isSafeInteger(size) || size > limits.maxFileBytes) throw new BackendError("too-large", `a document file is over ${limits.maxFileBytes} bytes`);
    let bytes: Buffer;
    try {
      bytes = await git(root, ["cat-file", "blob", object]);
    } catch (error) {
      if (error instanceof GitFailure && error.reason === "exit" && error.exitCode === 128) return null;
      throw error;
    }
    return { doc: parse(bytes).doc, version: versionOfBytes(bytes) };
  }

  async function listHistory(documentId: string, listOptions: { readonly limit?: number } = {}): Promise<readonly GitHistoryEntry[]> {
    const limit = Math.min(Math.max(Math.trunc(listOptions.limit ?? 50), 1), maxHistoryEntries);
    if (!Number.isFinite(limit)) throw new BackendError("invalid", "limit must be a number");
    const { root, location } = await locate(documentId);
    let output: Buffer;
    try {
      output = await git(root, ["log", `--max-count=${limit}`, "--no-color", "--no-show-signature", "--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%B%x1e", "--", location.relative]);
    } catch (error) {
      // A repository with no commits yet has no history.
      if (error instanceof GitFailure && /does not have any commits/i.test(error.stderr)) return [];
      throw error;
    }
    const entries: GitHistoryEntry[] = [];
    for (const record of output.toString("utf8").split("\x1e")) {
      const fields = record.replace(/^\n/, "").split("\x1f");
      const [commit, authorName, authorEmail, date] = fields;
      if (fields.length < 5 || commit === undefined || !commitId.test(commit)) continue;
      const message = fields.slice(4).join("\x1f");
      const actor = actorFromMessage(message);
      entries.push({
        commit,
        authorName: authorName ?? "",
        authorEmail: authorEmail ?? "",
        date: date ?? "",
        subject: message.trim().split("\n", 1)[0] ?? "",
        ...(actor ? { actor } : {}),
      });
    }
    return entries;
  }

  async function create(doc: Doc): Promise<{ readonly documentId: string; readonly version: string }> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const documentId = `draft-${randomBytes(6).toString("hex")}`;
      try {
        return { documentId, ...(await write(documentId, doc, null)) };
      } catch (error) {
        if (!(isBackendError(error) && error.kind === "conflict")) throw error;
      }
    }
    throw new BackendError("unavailable", "no free draft id after 5 tries");
  }

  return {
    load: (documentId) => asBackendError(() => load(documentId)),
    save: (documentId, doc, baseVersion) => asBackendError(() => write(documentId, doc, baseVersion)),
    create: (doc) => asBackendError(() => create(doc)),
    listHistory: (documentId, listOptions) => asBackendError(() => listHistory(documentId, listOptions)),
    loadAt: (documentId, commit) => asBackendError(() => loadAt(documentId, commit)),
    restore: (documentId, commit, baseVersion) =>
      asBackendError(async () => {
        const old = await loadAt(documentId, commit);
        if (old === null) throw new BackendError("not-found", "the commit has no such document");
        return write(documentId, old.doc, baseVersion, { subject: singleLine(`Restore ${documentId} to ${commit.slice(0, 8)}`) });
      }),
  };
}
