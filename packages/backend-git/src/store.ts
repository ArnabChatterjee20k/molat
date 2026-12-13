import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { BackendError, isBackendError, type DocumentStore, type LoadedDocument } from "@molat/backend";
import { defaultSchemaSpec, type Actor, type Block, type Doc, type SchemaSpec } from "@molat/engine";
import { fromMarkdown, markdownWorkOf, toMarkdown } from "@molat/format";
import { actorFromMessage, authorOf, singleLine, trailersOf } from "./commit-message.ts";
import { leadingPartOf } from "./front-matter.ts";
import { backendErrorForGit, GitFailure, runGit } from "./git.ts";
import { assertPlainPath, locateDocument, resolveWorkspaceFolder, segmentsOfDocumentId, temporaryPrefix, type DocumentLocation } from "./paths.ts";

/** What a workspace may hold. Past a limit, saves reject with `too-large`; files over `maxFileBytes` also don't load. */
export interface GitLimits {
  /** The largest document file, in bytes. */
  readonly maxFileBytes: number;
  /**
   * The most parsing work one document file may need (`maxWork` of `fromMarkdown`). Saves over it are
   * refused, so every document the store saves can be loaded again. The default fits 256 KiB of
   * ordinary paragraphs with their id comments.
   */
  readonly maxMarkdownWork: number;
  /** The most files in the workspace (tracked, plus untracked and not ignored). */
  readonly maxFiles: number;
  /** The most bytes in all those files together. */
  readonly maxTotalBytes: number;
  /** How long one git command may run, in milliseconds. */
  readonly gitTimeoutMs: number;
}

export const defaultGitLimits: GitLimits = {
  maxFileBytes: 256 * 1024,
  maxMarkdownWork: 300_000,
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
  /**
   * Called when a save's commit is made but the user's own index could not be updated to match (the file then shows as a
   * staged change, and committing it by hand would put the old content back). The save still succeeds: the commit is on
   * the branch and is not rolled back. Default: a warning on `console.warn`.
   */
  readonly onIndexNotUpdated?: (error: BackendError) => void;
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
  /**
   * Who made the change, when the commit was made by this store (from its `Molat-Actor`, `Model` and `Run-Id` trailers).
   * Anyone who can commit to the repository can write those trailers, so this is a label, not a verified identity.
   */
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
// Other processes are kept apart for the commit only: `update-ref` moves the branch only if it is still where the save
// started. The file write is covered only by a second version check right before the rename (see `replaceFile`).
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
  /** The repository's own folder (`.git`, or the linked worktree's folder). */
  readonly gitDirectory: string;
  /** The workspace folder's path inside the working tree, with a trailing slash; empty at the top. */
  readonly prefix: string;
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
      const [inside, gitDirectory, prefix] = (await git(root, ["rev-parse", "--is-inside-work-tree", "--absolute-git-dir", "--show-prefix"])).toString("utf8").split("\n");
      if (inside !== "true" || !gitDirectory) throw new BackendError("unavailable", "the workspace folder is not inside a Git working tree");
      return { root, gitDirectory, prefix: prefix ?? "" };
    })().catch((error: unknown) => {
      workspaceOpening = undefined;
      throw error;
    });
    return workspaceOpening;
  };

  const git = (cwd: string, args: readonly string[], environment?: Record<string, string>, input?: Uint8Array, config?: readonly string[]): Promise<Buffer> =>
    runGit(args, {
      cwd,
      gitPath,
      timeoutMs: limits.gitTimeoutMs,
      maxOutputBytes: maxGitOutputBytes,
      ...(environment ? { environment } : {}),
      ...(input ? { input } : {}),
      ...(config ? { config } : {}),
    });

  // `check-ignore` refuses --literal-pathspecs. A document path never starts with ":" (ids can't hold a colon), so it can't be read as pathspec magic.
  const checkIgnore = (cwd: string, path: string): Promise<Buffer> =>
    runGit(["check-ignore", "--quiet", "--", path], { cwd, gitPath, timeoutMs: limits.gitTimeoutMs, maxOutputBytes: maxGitOutputBytes, allowsPathspecMagic: true });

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
      maxWork: limits.maxMarkdownWork,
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

  /**
   * Writes the bytes next to the file and renames them over it. With `expected`, the file is read again right before
   * the rename and must still hold those bytes (null: must still not exist), or this throws a `conflict`. That shrinks
   * the window for an edit by another process to the time between this read and the rename; it can't close it, because
   * neither git's index lock nor the file system covers the write.
   */
  async function replaceFile(location: DocumentLocation, bytes: Buffer, expected?: Buffer | null): Promise<void> {
    const temporary = join(location.directory, `${temporaryPrefix}${randomBytes(6).toString("hex")}.tmp`);
    try {
      const handle = await open(temporary, "wx", 0o644);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (expected !== undefined) {
        const current = await readFileCapped(location);
        const isUnchanged = expected === null ? current === null : current !== null && current.equals(expected);
        if (!isUnchanged) throw new BackendError("conflict", "the document changed while it was being saved");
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
      let work = 0;
      try {
        work = markdownWorkOf(markdown);
      } catch {
        // Too deep to read back: parse() reports it the same way when the file is loaded.
      }
      if (work > limits.maxMarkdownWork) throw new BackendError("too-large", `the document needs more parsing work than the limit of ${limits.maxMarkdownWork} to read back`);
      const existingText = existing === null ? "" : existing.toString("utf8");
      const bytes = Buffer.from(leadingPartOf(existingText) + markdown, "utf8");
      if (bytes.length > limits.maxFileBytes) throw new BackendError("too-large", `the document is over ${limits.maxFileBytes} bytes as Markdown`);
      if (existing !== null && bytes.equals(existing)) return { version: versionOfBytes(existing) };

      // All the slow checks come before the write, so the version is re-checked as late as possible.
      await assertNotIgnored(root, location);
      await assertRoomFor(root, location, existing?.length ?? null, bytes.length);
      await mkdir(location.directory, { recursive: true });
      await assertPlainPath(root, location);
      await replaceFile(location, bytes, existing);

      const verb = existing === null ? "Create" : existingText.includes("<!-- b:") ? "Update" : "Add block ids to";
      const subject = saveOptions.subject ?? singleLine(`${verb} ${documentId}`);
      try {
        await commitFile(await workspace(), location, bytes, subject);
      } catch (error) {
        await undoWrite(location, existing);
        throw error;
      }
      return { version: versionOfBytes(bytes) };
    });
  }

  /** Refuses a path that .gitignore ignores, as `git add` would. A tracked file is never ignored. */
  async function assertNotIgnored(root: string, location: DocumentLocation): Promise<void> {
    try {
      await checkIgnore(root, location.relative);
    } catch (error) {
      if (error instanceof GitFailure && error.reason === "exit" && error.exitCode === 1) return;
      throw error;
    }
    throw new BackendError("forbidden", "the document's path is ignored by .gitignore");
  }

  /**
   * Commits the document's new bytes as one commit on the current branch, with git's plumbing and no filters, hooks or
   * editor: the bytes become a blob as they are (`hash-object --no-filters`), a temporary index that starts from HEAD
   * gets that one path changed (so the user's staged work never goes into the commit), and `update-ref` moves the
   * branch only if it is still where it was. Nothing is committed when the result equals HEAD (the file was edited
   * outside the editor and this save put it back). The user's own index gets the same one path, as `commit --only` did.
   */
  async function commitFile(opened: Workspace, location: DocumentLocation, bytes: Buffer, subject: string): Promise<void> {
    const { root, gitDirectory } = opened;
    const blob = (await git(root, ["hash-object", "-w", "--no-filters", "--stdin"], undefined, bytes)).toString("utf8").trim();
    const entry = `100644,${blob},${opened.prefix}${location.relative}`;
    const temporaryIndex = join(gitDirectory, `molat-index-${randomBytes(6).toString("hex")}`);
    const indexEnvironment = { GIT_INDEX_FILE: temporaryIndex };
    // A split index would leave a `sharedindex.*` file in the git directory that nothing cleans up.
    const noSplitIndex = ["core.splitIndex=false"];
    try {
      let parent: string | undefined;
      try {
        parent = (await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).toString("utf8").trim();
        await git(root, ["read-tree", parent], indexEnvironment, undefined, noSplitIndex);
      } catch (error) {
        // A repository with no commits yet has no HEAD to start from.
        if (!(error instanceof GitFailure && error.reason === "exit" && error.exitCode === 1 && parent === undefined)) throw error;
      }
      await git(root, ["update-index", "--add", "--cacheinfo", entry], indexEnvironment, undefined, noSplitIndex);
      const tree = (await git(root, ["write-tree"], indexEnvironment, undefined, noSplitIndex)).toString("utf8").trim();
      if (parent !== undefined) {
        const parentTree = (await git(root, ["rev-parse", `${parent}^{tree}`])).toString("utf8").trim();
        if (tree === parentTree) {
          await updateUserIndex(root, entry);
          return;
        }
      }
      const commit = (await git(root, ["commit-tree", tree, ...(parent === undefined ? [] : ["-p", parent]), "-m", subject, "-m", trailers], commitEnvironment))
        .toString("utf8")
        .trim();
      await git(root, ["update-ref", "-m", `commit: ${subject}`, "HEAD", commit, parent ?? ""], commitEnvironment);
    } finally {
      await unlink(temporaryIndex).catch(() => undefined);
    }
    await updateUserIndex(root, entry);
  }

  /**
   * Environment settings (`GIT_CONFIG_*`) that turn every configured clean, smudge and process filter into nothing,
   * and every `required` flag off (a required filter that can't run makes git fail instead of skipping it).
   * Writing the user's index can re-read recently written files through those filters (Git's check for entries as
   * new as the index itself), and a save must never run one.
   */
  async function inertFilters(root: string): Promise<Record<string, string>> {
    let listing: string;
    try {
      listing = (await git(root, ["config", "--name-only", "--get-regexp", "^filter\\..+\\.(clean|smudge|process|required)$"])).toString("utf8");
    } catch (error) {
      if (error instanceof GitFailure && error.reason === "exit" && error.exitCode === 1) return {};
      throw error;
    }
    const keys = [...new Set(listing.split("\n").filter((key) => key !== ""))];
    const environment: Record<string, string> = { GIT_CONFIG_COUNT: String(keys.length) };
    keys.forEach((key, index) => {
      environment[`GIT_CONFIG_KEY_${index}`] = key;
      environment[`GIT_CONFIG_VALUE_${index}`] = key.toLowerCase().endsWith(".required") ? "false" : "";
    });
    return environment;
  }

  /**
   * Puts the document's entry into the user's index, as `commit --only` did. The commit is already on the branch and
   * stays there, so a failure here doesn't fail the save: it goes to `onIndexNotUpdated` instead.
   */
  async function updateUserIndex(root: string, entry: string): Promise<void> {
    try {
      await git(root, ["update-index", "--add", "--cacheinfo", entry], await inertFilters(root));
    } catch (error) {
      const reason = error instanceof GitFailure ? backendErrorForGit(error) : new BackendError("unavailable", "the user's index could not be updated");
      const report = options.onIndexNotUpdated ?? ((failure: BackendError) => console.warn(`molat backend-git: ${failure.message}`));
      try {
        report(new BackendError(reason.kind, `the save is committed, but the index was not updated: ${reason.message}`, reason.retryAfterMs === undefined ? {} : { retryAfterMs: reason.retryAfterMs }));
      } catch {
        // A failing report must not fail a save that is already committed.
      }
    }
  }

  /** Puts the file back as it was after a failed commit. Best effort: the error that follows is the one that matters. */
  async function undoWrite(location: DocumentLocation, before: Buffer | null): Promise<void> {
    try {
      if (before === null) await unlink(location.absolute);
      else await replaceFile(location, before);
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
