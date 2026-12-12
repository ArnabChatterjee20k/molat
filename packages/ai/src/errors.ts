export type ModelProviderErrorCode =
  | "auth"
  | "rate_limited"
  | "overloaded"
  | "bad_request"
  | "server"
  | "stream_error"
  | "stream_interrupted";

const fixes: Record<ModelProviderErrorCode, string> = {
  auth: "Check the workspace's API key for this provider, and that it has access to the model.",
  rate_limited: "Wait and retry, or raise the provider account's rate limit.",
  overloaded: "The provider is overloaded. Retry with backoff.",
  bad_request: "The provider rejected the request. Check the model id and the message and tool shapes.",
  server: "The provider failed. Retry with backoff.",
  stream_error: "The provider reported an error mid-stream. Retry the call.",
  stream_interrupted: "The connection ended before the response finished. Retry the call.",
};

/** A failed model call. The message never contains the API key. */
export class ModelProviderError extends Error {
  override readonly name = "ModelProviderError";
  readonly code: ModelProviderErrorCode;
  readonly provider: string;
  readonly status: number | undefined;
  readonly fix: string;

  constructor(options: { code: ModelProviderErrorCode; provider: string; message: string; status?: number; fix?: string }) {
    super(`${options.provider}: ${options.message}`);
    this.code = options.code;
    this.provider = options.provider;
    this.status = options.status;
    this.fix = options.fix ?? fixes[options.code];
  }
}

export function codeForStatus(status: number): ModelProviderErrorCode {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limited";
  if (status === 503 || status === 529) return "overloaded";
  if (status >= 500) return "server";
  return "bad_request";
}

export type KeyStoreErrorCode = "master_key_missing" | "master_key_invalid" | "key_unreadable" | "key_empty";

const keyStoreFixes: Record<KeyStoreErrorCode, string> = {
  master_key_missing:
    "Set MOLAT_KEY_ENCRYPTION_KEY to 32 random bytes in base64 (`openssl rand -base64 32`). Keys are not stored without it.",
  master_key_invalid: "MOLAT_KEY_ENCRYPTION_KEY must be exactly 32 bytes, base64-encoded (`openssl rand -base64 32`).",
  key_unreadable:
    "The stored key could not be decrypted: the master key changed or the record was altered. Store the key again.",
  key_empty: "Pass a non-empty API key.",
};

export class KeyStoreError extends Error {
  override readonly name = "KeyStoreError";
  readonly code: KeyStoreErrorCode;
  readonly fix: string;

  constructor(code: KeyStoreErrorCode, message: string) {
    super(message);
    this.code = code;
    this.fix = keyStoreFixes[code];
  }
}
