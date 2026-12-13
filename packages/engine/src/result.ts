import type { MolatError, Result } from "./operation.ts";

export function ok(): Result;
export function ok<T>(value: T): Result<T>;
export function ok<T>(value?: T): Result<T | undefined> {
  return { ok: true, value };
}

export function fail(code: string, message: string, fix?: string, details?: Readonly<Record<string, unknown>>): { readonly ok: false; readonly error: MolatError } {
  const error: MolatError = { code, message, ...(fix !== undefined ? { fix } : {}), ...(details !== undefined ? { details } : {}) };
  return { ok: false, error };
}

/** Turns a MolatError into a thrown Error that keeps `code`, `fix` and `details`. Used where bad input is a programming error. */
export function errorOf(error: MolatError): Error & MolatError {
  return Object.assign(new Error(error.message), error);
}
