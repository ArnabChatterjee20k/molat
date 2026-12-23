import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { BackendError, isBackendError, type DocumentStore, type LoadedDocument } from "@molat/backend";
import { defaultSchemaSpec, type Actor, type Doc, type SchemaSpec } from "@molat/engine";
import { actorFromMessage, authorOf, singleLine, trailersOf } from "./commit-message.ts";
import { backendErrorForGit, GitFailure, runGit } from "./git.ts";
import { readMarkdownFile, writeMarkdownFile, type MarkdownFileReadOptions } from "./markdown-file.ts";
import type { BlockConflict } from "./merge-blocks.ts";
import { mergeIntoFile } from "./merge-file.ts";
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
   * Keep comment anchors and pending suggestions when reading a file. Default true: a file holds the document as it is,
   * suggestions included, so a load gives back what was saved. Each is checked, but who a suggestion is by is what the
   * file says, and anyone who can write to the repo can write that. With false they are dropped: the text and the blocks
   * stay, also those that were only suggested, and a document with pending suggestions loses them on its next load and save.
   */
  readonly keepReviewMarks?: boolean;
  /**
   * Called when a save's commit is made but the user's own index could not be updated to match (the file then shows as a
   * staged change, and committing it by hand would put the old content back). The save still succeeds: the commit is on
   * the branch and is not rolled back. Default: a warning on `console.warn`.
   */
  readonly onIndexNotUpdated?: (error: BackendError) => void;
  /**
   * Default false: a save on a version that is no longer the file's is a `conflict`, as the DocumentStore rules say.
   * When true, a save on a stale version merges the changes made outside the editor (a commit, Obsidian) into the
   * document block by block and saves the merge. That save writes a different document than the one it was given, so
   * the caller MUST replace its document with `result.merge.doc` and continue from the returned version. A caller that
   * keeps its own document would revert the outside changes with its next save. Only turn this on in a host that does that.
   */
  readonly mergeOutsideEdits?: boolean;
  /**
   * With `mergeOutsideEdits`: what a save does when both sides changed the same block (or one changed and one deleted
   * it). Blocks only one side touched are always merged. "reject" (default) fails the save with `conflict`.
   * "keep-both" saves the merge with both texts in it and lists the conflicts in the result's `merge`.
   */
  readonly blockConflicts?: "reject" | "keep-both";
}

/** What a save merged when the file had changed outside the editor since the document was loaded. */
export interface SaveMerge {
  /** The document as saved: the outside changes and ours. The caller continues from this document, not from the one it saved. */
  readonly doc: Doc;
  /** The blocks both sides touched; empty for a clean merge. */
  readonly conflicts: readonly BlockConflict[];
}

/** What a save gives back. `merge` is there only when `mergeOutsideEdits` is on and the save merged outside changes into the document. */
export interface GitSaveResult {
  readonly version: string;
  readonly merge?: SaveMerge;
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
  /**
   * Saves as a DocumentStore does: a save on a version that is no longer the file's is a `conflict`. With the
   * `mergeOutsideEdits` option, a file changed outside the editor since `baseVersion` (a commit, another tool) is
   * merged block by block instead (see `mergeByBlock`), and the caller must adopt `merge.doc`. The base text is found
   * in the store's recent loads and saves, else in the file's latest commits; when it is in neither, or the sides
   * can't be merged (or conflict, with `blockConflicts: "reject"`), the save is a `conflict`.
   */
  save(documentId: string, doc: Doc, baseVersion: string | null): Promise<GitSaveResult>;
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
const versionPattern = /^[0-9a-f]{64}$/;
/** A `cat-file --batch-check` or `--batch` header line of a blob: its object id and size. */
const blobLine = /^([0-9a-f]{40}|[0-9a-f]{64}) blob (\d{1,15})$/;
/** How many of a file's latest commits are searched for the text a save was based on. */
const maxBaseSearchCommits = 50;
/** How many recently loaded or saved file texts a store keeps as merge bases. */
const maxKnownFiles = 32;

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
 * the editor (Obsidian, a pull) change it, so the next save is a `conflict`, or with `mergeOutsideEdits` a block-by-block
 * merge (see `GitDocumentStore.save`).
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

  // The texts of files this store loaded or saved, newest last: the base of a later merge.
  const knownFiles = new Map<string, Buffer>();
  const remember = (documentId: string, bytes: Buffer): void => {
    const key = `${documentId}\0${versionOfBytes(bytes)}`;
    knownFiles.delete(key);
    knownFiles.set(key, bytes);
    if (knownFiles.size > maxKnownFiles) knownFiles.delete(knownFiles.keys().next().value!);
  };

  const readOptions: MarkdownFileReadOptions = {
    schema,
    maxLength: limits.maxFileBytes,
    maxWork: limits.maxMarkdownWork,
    ...(options.keepReviewMarks !== undefined ? { keepReviewMarks: options.keepReviewMarks } : {}),
  };

  function parse(bytes: Buffer): { readonly doc: Doc; readonly leading: string } {
    return readMarkdownFile(bytes.toString("utf8"), readOptions);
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
    const loaded = { doc: parse(bytes).doc, version: versionOfBytes(bytes) };
    remember(documentId, bytes);
    return loaded;
  }

  /** The text of the document's file with this version: from the store's memory, else from the latest commits of the file. Null when neither has it. */
  async function baseOf(root: string, documentId: string, location: DocumentLocation, version: string): Promise<Buffer | null> {
    const known = knownFiles.get(`${documentId}\0${version}`);
    if (known !== undefined) return known;
    if (!versionPattern.test(version)) return null;
    let listing: string;
    try {
      listing = (await git(root, ["log", `--max-count=${maxBaseSearchCommits}`, "--no-color", "--format=%H", "--", location.relative])).toString("utf8");
    } catch (error) {
      if (error instanceof GitFailure && /does not have any commits/i.test(error.stderr)) return null;
      throw error;
    }
    const commits = listing.split("\n").filter((commit) => commitId.test(commit)).slice(0, maxBaseSearchCommits);
    if (commits.length === 0) return null;
    // Sizes first, so a past version over the size cap is skipped instead of filling the output of the next command.
    const sizes = (await git(root, ["cat-file", "--batch-check"], undefined, Buffer.from(commits.map((commit) => `${commit}:./${location.relative}\n`).join(""), "utf8"))).toString("utf8");
    const seen = new Set<string>();
    let batch: string[] = [];
    let batchBytes = 0;
    for (const line of sizes.split("\n")) {
      // "<object id> blob <size>". Anything else ("<name> missing", a tree) has no text to merge from; a name can hold spaces.
      const found = blobLine.exec(line);
      if (found === null) continue;
      const blob = found[1]!;
      // Each answer is its header, the content and a newline.
      const answerBytes = Number(found[2]) + 100;
      if (Number(found[2]) > limits.maxFileBytes || answerBytes > maxGitOutputBytes || seen.has(blob)) continue;
      seen.add(blob);
      // One command's output stays under the output cap; older versions are read by the next one.
      if (batchBytes + answerBytes > maxGitOutputBytes) {
        const base = await blobWithVersion(root, batch, version);
        if (base !== null) return base;
        batch = [];
        batchBytes = 0;
      }
      batch.push(blob);
      batchBytes += answerBytes;
    }
    return batch.length === 0 ? null : blobWithVersion(root, batch, version);
  }

  /** The bytes of the first of these blobs whose text has this version, or null. */
  async function blobWithVersion(root: string, blobs: readonly string[], version: string): Promise<Buffer | null> {
    const answer = await git(root, ["cat-file", "--batch"], undefined, Buffer.from(blobs.map((blob) => `${blob}\n`).join(""), "utf8"));
    let at = 0;
    while (at < answer.length) {
      const lineEnd = answer.indexOf(0x0a, at);
      if (lineEnd === -1) break;
      const header = blobLine.exec(answer.toString("utf8", at, lineEnd));
      at = lineEnd + 1;
      if (header === null) break;
      const size = Number(header[2]);
      if (at + size > answer.length) break;
      const bytes = answer.subarray(at, at + size);
      at += size + 1;
      if (versionOfBytes(bytes) === version) return Buffer.from(bytes);
    }
    return null;
  }

  /** Merges the editor's document into the file as it is now, or null when it can't be done (see `GitDocumentStore.save`). */
  async function mergeOutsideChanges(root: string, documentId: string, location: DocumentLocation, baseVersion: string, ours: Doc, current: Buffer): Promise<SaveMerge | null> {
    const baseBytes = await baseOf(root, documentId, location, baseVersion);
    if (baseBytes === null) return null;
    return mergeIntoFile(baseBytes.toString("utf8"), ours, current.toString("utf8"), readOptions);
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
    /** The document replaces the file's content: a restore, which must not merge. */
    readonly replaces?: boolean;
  }

  async function write(documentId: string, ours: Doc, baseVersion: string | null, saveOptions: SaveOptions = {}): Promise<GitSaveResult> {
    const { root, location } = await locate(documentId);
    return inOrder(root, async () => {
      const existing = await readFileCapped(location);
      if (baseVersion === null) {
        if (existing !== null) throw new BackendError("conflict", "the document already exists");
      } else if (existing === null) {
        throw new BackendError("not-found", "the document doesn't exist");
      }

      let doc = ours;
      let merge: SaveMerge | undefined;
      if (baseVersion !== null && existing !== null && versionOfBytes(existing) !== baseVersion) {
        if (options.mergeOutsideEdits !== true) throw new BackendError("conflict", "the document changed since it was loaded");
        const merged = saveOptions.replaces === true ? null : await mergeOutsideChanges(root, documentId, location, baseVersion, ours, existing);
        if (merged === null) throw new BackendError("conflict", "the document changed since it was loaded");
        if (merged.conflicts.length > 0 && options.blockConflicts !== "keep-both") {
          throw new BackendError("conflict", `the document changed since it was loaded, and ${merged.conflicts.length} blocks were changed on both sides`);
        }
        doc = merged.doc;
        merge = merged;
      }

      const existingText = existing === null ? "" : existing.toString("utf8");
      const bytes = Buffer.from(writeMarkdownFile(doc, existingText, readOptions).text, "utf8");
      if (bytes.length > limits.maxFileBytes) throw new BackendError("too-large", `the document is over ${limits.maxFileBytes} bytes as Markdown`);
      if (existing !== null && bytes.equals(existing)) return { version: versionOfBytes(existing), ...(merge ? { merge } : {}) };

      // All the slow checks come before the write, so the version is re-checked as late as possible.
      await assertNotIgnored(root, location);
      await assertRoomFor(root, location, existing?.length ?? null, bytes.length);
      await mkdir(location.directory, { recursive: true });
      await assertPlainPath(root, location);
      await replaceFile(location, bytes, existing);

      const verb = existing === null ? "Create" : merge ? "Merge outside changes into" : existingText.includes("<!-- b:") ? "Update" : "Add block ids to";
      const subject = saveOptions.subject ?? singleLine(`${verb} ${documentId}`);
      try {
        await commitFile(await workspace(), location, bytes, subject);
      } catch (error) {
        await undoWrite(location, existing);
        throw error;
      }
      remember(documentId, bytes);
      return { version: versionOfBytes(bytes), ...(merge ? { merge } : {}) };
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
        // No retry hint: the save is done, and nothing retries the index update.
        report(new BackendError(reason.kind, `the save is committed, but the index was not updated: ${reason.message}`));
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

  /** The file as committed in `commit`, or null when the commit or the file isn't there. Refuses a file over the size cap. */
  async function blobAt(root: string, location: DocumentLocation, commit: string): Promise<Buffer | null> {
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
    try {
      return await git(root, ["cat-file", "blob", object]);
    } catch (error) {
      if (error instanceof GitFailure && error.reason === "exit" && error.exitCode === 128) return null;
      throw error;
    }
  }

  async function loadAt(documentId: string, commit: string): Promise<LoadedDocument | null> {
    if (typeof commit !== "string" || !commitId.test(commit)) throw new BackendError("invalid", "a commit is a full lowercase hexadecimal commit id");
    const { root, location } = await locate(documentId);
    const bytes = await blobAt(root, location, commit);
    if (bytes === null) return null;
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
        return write(documentId, old.doc, baseVersion, { subject: singleLine(`Restore ${documentId} to ${commit.slice(0, 8)}`), replaces: true });
      }),
  };
}
