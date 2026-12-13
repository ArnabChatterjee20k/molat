// Document ids as relative paths: the rules that keep an id inside its workspace. No file system, so every runtime can use it.
import { BackendError } from "@molat/backend";

const maxIdLength = 512;
const maxSegmentLength = 200;
/** Temporary files are written next to the document with this prefix, so no document may use it. */
export const temporaryPrefix = ".molat-";

// Control characters, backslash and colon (Windows separators and drive letters).
const forbiddenCharacter = /[\u0000-\u001f\u007f\\:]/;

// What Git's own checks for a `.git` path component see through: code points that HFS+ ignores, trailing dots and
// spaces and the 8.3 short name `git~1` on Windows, and letter case.
const ignorableCodePoints = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

function isGitDirectoryName(segment: string): boolean {
  const name = segment.replace(ignorableCodePoints, "").replace(/[. ]+$/, "").toLowerCase();
  return name === ".git" || name === "git~1";
}

/**
 * The folders and file name (without `.md`) a document id stands for: "notes/ideas" is `notes/ideas.md`.
 * Rejects an empty id, an absolute path, `.` and `..`, `.git` in any spelling Git itself treats as `.git` (case, `git~1`, trailing dots, ignorable code points), backslashes, drive letters and control characters.
 */
export function segmentsOfDocumentId(documentId: unknown): readonly string[] {
  if (typeof documentId !== "string" || documentId.length === 0 || documentId.length > maxIdLength) {
    throw new BackendError("invalid", `a document id is a relative path of 1 to ${maxIdLength} characters`);
  }
  if (forbiddenCharacter.test(documentId)) throw new BackendError("invalid", "a document id has a backslash, colon or control character");
  const segments = documentId.split("/");
  for (const segment of segments) {
    const isUnsafe =
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment.length > maxSegmentLength ||
      segment !== segment.trim() ||
      segment.endsWith(".") ||
      isGitDirectoryName(segment) ||
      segment.startsWith(temporaryPrefix);
    if (isUnsafe) throw new BackendError("invalid", "a document id has an empty, absolute, parent (..), hidden Git or otherwise unsafe path segment");
  }
  return segments;
}
