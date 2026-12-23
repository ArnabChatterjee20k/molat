// What `add_comment` needs from a comment store: the part of the `CommentStore` contract in @molat/backend it uses, written
// out here because that package's types need a browser's. test-support/agent-comments.test.ts checks that the two agree.

/** Where the threads agents start are kept. A `CommentStore` from @molat/backend is one. */
export interface AgentCommentStore {
  create(documentId: string, anchor: { readonly quote: string; readonly blockId: string }, body: string): Promise<{ readonly id: string }>;
}

/** The largest strings a comment store accepts, in UTF-16 units. */
export const commentLimits = { maxBodyChars: 10_000, maxQuoteChars: 1_000, maxBlockIdChars: 128 } as const;

/** Why a store refused, as the `BackendError` it rejects with says; undefined for any other error. */
export function refusalKind(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { name, kind } = error as { name?: unknown; kind?: unknown };
  return name === "BackendError" && typeof kind === "string" && /^[a-z-]{1,40}$/.test(kind) ? kind : undefined;
}
