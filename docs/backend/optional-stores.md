# Optional stores

Each one is its own small contract. Add only the ones you need; the editor hides the features whose store is missing.

## CommentStore (experimental)

Comment threads. **Experimental:** the final comment model is settled in the review and comments work (issue #31), so these types may change.

A thread is anchored by its id: the text it is about carries a `comment` mark `{ thread }` in the document, so the anchor moves with the text through edits, splits, merges, sync and undo. The store never sees editor positions. `CommentAnchor` is what the store keeps to show a thread whose text is gone (a *detached* thread): the words it was started on, and the block it started in.

```ts
interface CommentAnchor { quote: string; blockId: BlockId }
interface Comment { id: string; author: Actor; body: string; createdAt: number }
interface CommentThread { id: string; documentId: string; anchor: CommentAnchor; comments: readonly Comment[]; isResolved: boolean }

interface CommentStore {
  list(documentId: string): Promise<readonly CommentThread[]>;
  get(threadId: string): Promise<CommentThread | null>;
  create(documentId: string, anchor: CommentAnchor, body: string): Promise<CommentThread>;
  reply(threadId: string, body: string): Promise<Comment>;
  resolve(threadId: string, isResolved: boolean): Promise<void>;
  delete?(threadId: string, isDeleted: boolean): Promise<void>;
  subscribe?(documentId: string, listener: (threads: readonly CommentThread[]) => void): Unsubscribe;
}
```

Rules:

- `create` and `reply` resolve once stored. Ids are made by the backend, and a thread id matches `isAnchorId` (1 to 64 of `A-Z a-z 0-9 _ -`), because the `comment` mark carries it.
- **A missing thread is "no thread".** An anchor in the document can outlive its thread (for example, undo of a deletion after the thread was removed), so `get` of an id with no thread resolves with `null`, never an error. Look ids up in a `Map` (or `Object.create(null)`), so an id such as `constructor` or `__proto__` finds nothing. `reply` and `resolve` on a missing thread reject with `not-found`.
- **`delete` is optional, and can be taken back.** `delete(id, true)` makes the thread a missing one: `get` returns `null`, `list` leaves it out, `reply` and `resolve` reject with `not-found`. `delete(id, false)` brings it back as it was, with its id, comments, authors, dates and resolved state: the editor's Undo calls it. So keep a deleted thread for a while (a flag on it will do), and erase it later if you want to. Doing either twice is no error. An id that never was, or whose thread is erased, is `not-found`. You decide who may delete (everyone who may comment, or only the person who started the thread); refuse others with `forbidden`. Without `delete`, the editor shows no Delete button. The editor takes the thread's mark out of the text itself, and puts it back on Undo.
- Offer `subscribe` when several people use the document: call the listener with the whole list after anyone starts, answers, resolves, reopens, deletes or brings back a thread. Without it, a person's comment panel may keep showing a thread as open after someone else resolves it.
- `anchor.quote` and `anchor.blockId` are stored as given, or refused when over their caps. The quote is plain text; the editor cuts a longer selection, or a longer block id, down to its cap before it creates a thread.
- `author` is set by the backend from its own check of the credentials, where it has one.
- `createdAt` comes from the backend's clock. Comments are listed oldest first.
- `body` is plain text. The editor never renders it as HTML.
- Strings are capped, because agents write comments: `body` at 10000, `anchor.quote` at 1000 and `anchor.blockId` at 128 UTF-16 code units (what `String.length` counts). Over a cap, reject with `too-large` and store nothing. An empty `body` is `invalid`.
- Errors: `forbidden` when this identity may not comment, `unauthorized` without valid credentials, `not-found` for `reply`, `resolve` and `delete` on an unknown thread.

## SuggestionDetailsStore (experimental)

What a suggestion carries beyond the change itself, keyed by suggestion id. The suggested words and who suggested them are in the document (the `insertion` and `deletion` marks carry `{ suggestion, author }`), so the document alone still says what changes. The store holds the rest, which keeps every text run small. The Molat Writer demo and agent suggestions (issues #343 and #29) use it. **Experimental**, like `CommentStore`.

```ts
interface SuggestionDetails { suggestion: string; kind?: string; reason?: string; alternatives: readonly string[]; skill?: string; createdAt: number }
interface SuggestionDetailsInput { kind?: string; reason?: string; alternatives?: readonly string[]; skill?: string }

interface SuggestionDetailsStore {
  put(documentId: string, suggestionId: string, details: SuggestionDetailsInput): Promise<SuggestionDetails>;
  get(documentId: string, suggestionId: string): Promise<SuggestionDetails | null>;
  list(documentId: string): Promise<readonly SuggestionDetails[]>;
}
```

Provide it as `Backend.suggestionDetails`. The editor shows a suggestion without details when the store is missing, and when `get` returns `null`.

Rules:

- Details belong to one document: the same suggestion id in two documents is two records.
- `put` replaces any earlier details for the id (a field left out is cleared) and sets `createdAt` from the backend's clock, so `createdAt` says when the details were last written, not when the suggestion was made. It needs the same access as `CommentStore.create`: a reader gets `forbidden`.
- **No details is not an error.** `get` resolves with `null` for a suggestion that has none, including an id such as `constructor` or `__proto__` (look ids up in a `Map` or `Object.create(null)`).
- `put` with a suggestion id that doesn't match `isAnchorId` is `invalid`. `get` with one finds nothing, so it returns `null`.
- `kind` says what sort of change it is ("Grammar", "Shorter"), in the words to show: the card shows it as a label, and `<molat-suggestions-panel>` groups by it. It is one line of text: a `kind` that is blank or holds a line break or another control character is `invalid` (`isSuggestionKind` checks this). Two suggestions are of the same kind when the text is the same.
- Everything is capped, because agents write it: `kind` at 64, `reason` at 2000, `skill` at 128, at most 8 `alternatives` of at most 1000 UTF-16 code units each. Over a cap, reject with `too-large` and store nothing.
- All text is plain. The editor never renders it as HTML. `author` is not stored here: it is in the document's marks.
- Errors: `forbidden`, `unauthorized`, `invalid`, `too-large`.

### Limits

| Name | Value | Meaning |
|---|---|---|
| `commentLimits.maxBodyChars` | 10000 | Largest comment body. |
| `commentLimits.maxQuoteChars` | 1000 | Largest `CommentAnchor.quote`. |
| `commentLimits.maxBlockIdChars` | 128 | Largest `CommentAnchor.blockId`. |
| `suggestionDetailsLimits.maxKindChars` | 64 | Largest `kind`. |
| `suggestionDetailsLimits.maxReasonChars` | 2000 | Largest `reason`. |
| `suggestionDetailsLimits.maxAlternatives` | 8 | Most `alternatives`. |
| `suggestionDetailsLimits.maxAlternativeChars` | 1000 | Largest single alternative. |
| `suggestionDetailsLimits.maxSkillChars` | 128 | Largest `skill`. |

## AssetStore

```ts
interface AssetStore {
  upload(file: Blob, context: { documentId: string; name: string; kind?: "image" | "video" | "audio" | "file" }): Promise<{ url: string }>;
  remove?(url: string, context: { documentId: string }): Promise<void>;
}
```

Rules:

- `upload` resolves once the file is stored, with an http(s) URL that everyone who can read the document can load.
- The editor uses the URL only if it passes `isSafeImageUrl` (images) or `isSafeMediaSrc` (videos, sounds and other files) from `@molat/engine`.
- `context.kind` says what the file is for: something to show, to play, or to download. Without it, the file is an image. Reject a kind you don't take, or a file that isn't of it, with `invalid`. Serve a `file` as a download (`Content-Disposition: attachment`), so an uploaded page never opens as one.
- Over your size limit, reject with `too-large`.
- On your backend, the file's bytes, type and name are untrusted. Check the type from the bytes, cap the size, and don't serve uploads from your app's own origin.
- `remove` is optional. The editor calls it only for a file it has just uploaded and never put in the document: the person cancelled, chose Remove file, or closed the panel. It deletes the file, and resolves too when the file is already gone. It needs the access `upload` needs.
- `remove` never deletes a file a saved document may use. Refuse an address that `upload` didn't return for this document (`forbidden`, `invalid` or `not-found`), and a file you can tell is in use. If two uploads of the same bytes get one address in your store, leave `remove` out.
- Without `remove`, and when the page is closed during an upload, a dropped file stays in the store. To clean those up, delete files older than your longest-kept version that no document, restore point or draft names. Never delete by age alone.

### In the editor

Set `assets` and `documentId` on `<molat-editor>`, once. A `<molat-slash-menu>` pointed at that editor reads them: Image, Video, Audio and File then offer an upload, and an image pasted into the editor is uploaded and inserted. Images can be up to 10 MB and the others up to 100 MB, unless your backend takes less.

```ts
const editor = document.querySelector("molat-editor")!;
editor.assets = backend.assets;
editor.documentId = "doc-1";
```

Both are plain properties (set again, or `null`, at any time). Setting `assets` or `documentId` on the `<molat-slash-menu>` itself wins over the editor's.

### With molat-server

`createMolatBackend` returns an `assets` store, and `createMolatAssetStore({ url, identity })` from `@molat/backend-molat` makes one on its own. It talks to the server's upload endpoint:

- `POST /assets/<documentId>` with `Authorization: Bearer <token>` and the file's bytes as the body. `?kind=video`, `audio` or `file` says what it is for; without it, an image. The token needs `edit` access to the document. Answers `201 {"url": "/assets/<documentId>/<name>"}`; the store returns that address made absolute on the server's origin.
- `GET /assets/<documentId>/<name>` serves it back. An `<img>` can't send a token, so the 128-bit random `<name>` is what grants reading: treat the address as a secret link. The response carries `Content-Type` from the bytes sniffed at upload, `X-Content-Type-Options: nosniff`, `Content-Disposition: inline; filename="<name>"` and a sandboxing `Content-Security-Policy`. It answers a `Range` of bytes with `206`, so a player can skip ahead.
- `DELETE /assets/<documentId>/<name>` takes back an upload (`204`). Only the person who uploaded it can, with `edit` access, within an hour, and only while the document doesn't contain it; otherwise `403` and the file stays. The server checks only the current text of that one document, so send this only for a file that was never put in any document: undo, a restore point or another document may still need one that was. The server remembers uploads in memory, so after a restart it keeps every file.
- An image must be a PNG, JPEG, GIF, WebP or AVIF, checked by their first bytes (`415` otherwise; SVG is refused). The name and content type the client gives are ignored.
- A video or a sound must be an MP4, MOV, WebM, MP3, M4A, AAC, WAV, Ogg or FLAC, checked the same way.
- A `file` can be anything. It is served as `application/octet-stream` and `Content-Disposition: attachment`, so a browser saves it and never shows it. `?name=` on its address, which the store adds, is the name it is saved under.
- The size an image's header claims must be readable (`415` for a damaged or cut-short file) and stay within 16,384 pixels a side and 40 million pixels in all (`413`).
- The size cap is `MOLAT_ASSETS_MAX_BYTES` (default 10 MiB, at most 64 MiB): raise it for videos. A declared length over it is refused with `413` before any of the body is read, and a body that grows past it is cut off. A body that takes longer than 30 s is refused with `408`.
- Uploads are limited per actor (`429`), in number at once per actor (`429`, default 2) and in all (`503`). A refused upload closes its connection, and storing a file that takes longer than 30 s is refused with `504` and frees its slot. `GET` streams the file from the bucket and `HEAD` reads no content. Uploads are stored in the server's S3 bucket under `assets/`. `MOLAT_ASSETS=off` removes both routes. Embedding the server yourself, pass `assets: { storage }` to `createCollabServer`.
- Serve the server from an origin of its own, not your app's.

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
