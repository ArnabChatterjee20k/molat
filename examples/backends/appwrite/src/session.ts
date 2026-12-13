// What every Appwrite adapter here shares: who is signed in, deadlines, and Appwrite's errors in the editor's terms.
import { BackendError, isBackendError } from "@molat/backend";
import { Account, AppwriteException, type Client } from "appwrite";

/** Where Molat's data lives in an Appwrite project. Create it with the setup in the README. */
export interface AppwriteProject {
  /** An Appwrite client, signed in the way your app signs in (a session cookie in the browser). */
  readonly client: Client;
  /** Default `molat`. */
  readonly databaseId?: string;
  /** The user label that may edit. Default `molat-editor`. */
  readonly editorLabel?: string;
  /** The user label every member has, editors included; presence and assets are readable by it. Default `molat-member`. */
  readonly memberLabel?: string;
  /** How long one call to Appwrite may take before it counts as `offline`. Default 10 s. */
  readonly timeoutMs?: number;
}

export interface Settings {
  readonly client: Client;
  readonly databaseId: string;
  readonly editorLabel: string;
  readonly memberLabel: string;
  readonly timeoutMs: number;
}

export function settingsOf(project: AppwriteProject): Settings {
  return {
    client: project.client,
    databaseId: project.databaseId ?? "molat",
    editorLabel: project.editorLabel ?? "molat-editor",
    memberLabel: project.memberLabel ?? "molat-member",
    timeoutMs: project.timeoutMs ?? 10_000,
  };
}

export interface SignedInUser {
  readonly id: string;
  readonly isEditor: boolean;
}

/** The signed-in user, and calls made as them. */
export interface Session {
  user(): Promise<SignedInUser>;
  /** Runs `work` as the signed-in user, with a deadline; its failure as a `BackendError`. */
  run<T>(work: (user: SignedInUser) => Promise<T>): Promise<T>;
}

/**
 * Appwrite answers a guest and a signed-in user without permission with the same 401 (`user_unauthorized`). So the
 * adapters ask who is signed in first (remembered; asked again after a failure): failing that is `unauthorized`. A 401
 * later is `forbidden`, unless asking again shows the session has ended meanwhile.
 */
export function createSession(settings: Settings): Session {
  const account = new Account(settings.client);
  let known: Promise<SignedInUser> | undefined;
  function user(): Promise<SignedInUser> {
    known ??= call(settings, () => account.get(), "unauthorized").then(
      (found) => ({ id: found.$id, isEditor: found.labels.includes(settings.editorLabel) }),
      (error: unknown) => {
        known = undefined;
        throw error;
      },
    );
    return known;
  }
  return {
    user,
    async run(work) {
      const signedIn = await user();
      try {
        return await call(settings, () => work(signedIn));
      } catch (error) {
        if (isBackendError(error) && error.kind === "forbidden" && error.cause instanceof AppwriteException && error.cause.code === 401) {
          known = undefined;
          await user();
        }
        throw error;
      }
    },
  };
}

/**
 * One call to Appwrite with a deadline, its failure as a `BackendError`. `on401` is what a 401 means here:
 * `unauthorized` for `account.get()`, `forbidden` once the user is known to be signed in.
 */
export async function call<T>(settings: Settings, work: () => Promise<T>, on401: "unauthorized" | "forbidden" = "forbidden"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new BackendError("offline", "Appwrite took too long to answer")), settings.timeoutMs);
  });
  try {
    return await Promise.race([work(), deadline]);
  } catch (cause) {
    throw backendErrorFrom(cause, on401);
  } finally {
    clearTimeout(timer);
  }
}

/** Appwrite's error as the editor's. A failure that isn't an answer from Appwrite (no network) is `offline`. */
export function backendErrorFrom(cause: unknown, on401: "unauthorized" | "forbidden" = "forbidden"): BackendError {
  if (isBackendError(cause)) return cause;
  if (!(cause instanceof AppwriteException) || cause.code === 0) return new BackendError("offline", "Appwrite didn't answer", { cause });
  const what = `Appwrite answered ${cause.code} ${cause.type}`;
  const { code, type } = cause;
  // A signed-in user without permission gets `user_unauthorized`; anything else about credentials is theirs to renew.
  if (code === 401) return new BackendError(type === "user_unauthorized" ? on401 : "unauthorized", what, { cause });
  if (code === 403) return new BackendError("forbidden", what, { cause });
  if (code === 404) return new BackendError("not-found", what, { cause });
  if (code === 409) return new BackendError("conflict", what, { cause });
  if (code === 413 || type === "storage_invalid_file_size") return new BackendError("too-large", what, { cause });
  if (code === 429) return new BackendError("rate-limited", what, { cause });
  if (code >= 500) return new BackendError("unavailable", what, { cause });
  return new BackendError("invalid", what, { cause });
}

/** A random id Appwrite accepts (`[a-zA-Z0-9._-]`, at most 36 characters, not starting with a special one). */
export function randomId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}
