// Document ids become file paths inside the workspace. Everything here refuses what could leave it.
import type { Stats } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { BackendError } from "@molat/backend";

export { segmentsOfDocumentId, temporaryPrefix } from "./document-id.ts";

export interface DocumentLocation {
  /** Slash-separated, relative to the workspace folder. */
  readonly relative: string;
  readonly absolute: string;
  /** The folder the file is in, absolute. */
  readonly directory: string;
  readonly segments: readonly string[];
}

export function locateDocument(root: string, segments: readonly string[]): DocumentLocation {
  const parts = [...segments.slice(0, -1), `${segments[segments.length - 1]}.md`];
  return {
    relative: parts.join("/"),
    absolute: join(root, ...parts),
    directory: join(root, ...parts.slice(0, -1)),
    segments: parts,
  };
}

/** The workspace folder with symbolic links resolved. Every document path is checked against this one. */
export async function resolveWorkspaceFolder(folder: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(folder);
    if (!(await stat(real)).isDirectory()) throw new Error("not a folder");
  } catch {
    throw new BackendError("unavailable", "the workspace folder doesn't exist or isn't a folder");
  }
  return real.endsWith(sep) ? real.slice(0, -1) : real;
}

/**
 * Refuses a document whose path goes through a symbolic link (a link can point outside the workspace), or whose file
 * is not a regular file. Parts that don't exist yet are fine. Call it again after creating folders.
 */
export async function assertPlainPath(root: string, location: DocumentLocation): Promise<void> {
  let current = root;
  for (const [index, part] of location.segments.entries()) {
    current = join(current, part);
    let info: Stats;
    try {
      info = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (info.isSymbolicLink()) throw new BackendError("forbidden", "a document path goes through a symbolic link");
    const isLast = index === location.segments.length - 1;
    if (isLast ? !info.isFile() : !info.isDirectory()) throw new BackendError("invalid", "a document path is not a folder or a regular file");
  }
}
