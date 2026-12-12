# Optional stores

Each one is its own small contract. Add only the ones you need; the editor hides the features whose store is missing.

## CommentStore (experimental)

Comment threads anchored to text. **Experimental:** the final comment model is settled in the review and comments work (issue #31), so these types may change.

```ts
interface CommentAnchor { blockId: BlockId; from: string; to: string }
interface Comment { id: string; author: Actor; body: string; createdAt: number }
interface CommentThread { id: string; documentId: string; anchor: CommentAnchor; comments: readonly Comment[]; isResolved: boolean }

interface CommentStore {
  list(documentId: string): Promise<readonly CommentThread[]>;
  create(documentId: string, anchor: CommentAnchor, body: string): Promise<CommentThread>;
  reply(threadId: string, body: string): Promise<Comment>;
  resolve(threadId: string, isResolved: boolean): Promise<void>;
  subscribe?(documentId: string, listener: (threads: readonly CommentThread[]) => void): Unsubscribe;
}
```

Rules:

- `from` and `to` are made by the editor, as positions that follow edits. Store them as given; never interpret them.
- `create` and `reply` resolve once stored. Ids are made by the backend.
- `author` is set by the backend from its own check of the credentials, where it has one.
- `createdAt` comes from the backend's clock.
- `body` is plain text. The editor never renders it as HTML.
- Errors: `forbidden` when this identity may not comment, and `not-found` for an unknown thread.

## AssetStore

```ts
interface AssetStore {
  upload(file: Blob, context: { documentId: string; name: string }): Promise<{ url: string }>;
}
```

Rules:

- `upload` resolves once the file is stored, with an http(s) URL that everyone who can read the document can load.
- The editor uses the URL only if it passes `isSafeImageUrl` (images) or `isSafeLinkUrl` (files) from `@molat/engine`.
- Over your size limit, reject with `too-large`.
- On your backend, the file's bytes, type and name are untrusted. Check the type from the bytes, cap the size, and don't serve uploads from your app's own origin.

## UnfurlService

```ts
interface UnfurlService {
  unfurl(url: string): Promise<EmbedData | null>;   // EmbedData from @molat/embeds
}
```

Rules:

- Resolves with the link preview, or null when the page has none.
- A server-side implementation fetches the user's URL through one fetcher that allows only public addresses. `fetchPublic` in `@molat/embeds/server` does this, and `createUnfurlHandler` there is a ready-made endpoint.
- The result is untrusted. The editor reads it through `readEmbedData`.

## AI

`Backend.ai` takes a `ModelProvider` from `@molat/ai`, with the host's own key. See that package for the providers it ships.
