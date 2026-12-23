// The one error an app gets from an open document, whichever kind of backend it is on.
import { BackendError, isBackendError, type BackendErrorKind } from "@molat/backend";
import { LocalStoreError, type LocalStoreErrorCode, type SyncErrorCode } from "@molat/offline";

/**
 * - `offline`: the backend can't be reached, or can't answer now. It is tried again.
 * - `unauthorized`: sign in again.
 * - `no-access`: this user may not open the document.
 * - `read-only`: this user may read the document but not change it; what they changed isn't sent.
 * - `not-found`: the document doesn't exist, or nobody has written to it and this user may not.
 * - `conflict`: someone else saved first, and there is nowhere to keep this version as a draft.
 * - `document-too-large`: the backend doesn't take a document or a change of this size.
 * - `refused`: the backend, or this browser, can't use the document or the change. The message says why.
 * - `local-copy-unreadable`, `local-copy-cleared`: this browser's copy can't be read, or was deleted.
 * - `storage-full`, `storage-unavailable`: this browser can't keep the document.
 */
export type DocumentErrorCode =
  | "offline"
  | "unauthorized"
  | "no-access"
  | "read-only"
  | "not-found"
  | "conflict"
  | "document-too-large"
  | "refused"
  | "local-copy-unreadable"
  | "local-copy-cleared"
  | "storage-full"
  | "storage-unavailable";

/** `cause` is the backend's own error, if there is one. The message is for logs; show people something for the `code`. */
export class DocumentError extends Error {
  override readonly name = "DocumentError";
  readonly code: DocumentErrorCode;
  /** When `close()` rejects: the last edits are kept in this browser, and saved when the document is opened here again. */
  readonly isKeptInBrowser: boolean;

  constructor(code: DocumentErrorCode, message: string, options: { cause?: unknown; isKeptInBrowser?: boolean } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.isKeptInBrowser = options.isKeptInBrowser ?? false;
  }
}

const backendCodes: Readonly<Record<BackendErrorKind, DocumentErrorCode>> = {
  offline: "offline",
  unavailable: "offline",
  "rate-limited": "offline",
  unauthorized: "unauthorized",
  forbidden: "read-only",
  "not-found": "not-found",
  conflict: "conflict",
  "too-large": "document-too-large",
  invalid: "refused",
};

const storageCodes: Readonly<Partial<Record<SyncErrorCode | LocalStoreErrorCode, DocumentErrorCode>>> = {
  unreadable: "local-copy-unreadable",
  "local-copy-unreadable": "local-copy-unreadable",
  cleared: "local-copy-cleared",
  "local-copy-cleared": "local-copy-cleared",
  "storage-full": "storage-full",
  unavailable: "storage-unavailable",
  "storage-unavailable": "storage-unavailable",
};

/** What a call to the backend failed with. `forbidden` is `forbiddenCode`: to read at all, or only to write. */
export function backendErrorOf(error: unknown, forbiddenCode: "no-access" | "read-only" = "read-only"): DocumentError {
  if (error instanceof DocumentError) return error;
  if (error instanceof LocalStoreError) return storageErrorOf(error);
  const message = error instanceof Error ? error.message : String(error);
  if (!isBackendError(error)) return new DocumentError("refused", message, { cause: error });
  return new DocumentError(error.kind === "forbidden" ? forbiddenCode : backendCodes[error.kind], message, { cause: error });
}

/** What keeping the document in this browser failed with. */
export function storageErrorOf(error: { readonly message: string; readonly code?: unknown }): DocumentError {
  const code = storageCodes[error.code as keyof typeof storageCodes] ?? "storage-unavailable";
  return new DocumentError(code, error.message, { cause: error });
}

/** The answer, or a `BackendError` (`offline`) when it takes longer than `ms`. */
export function answerWithin<T>(ms: number, answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BackendError("offline", "no answer in time")), ms);
  });
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}
