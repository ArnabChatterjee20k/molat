# @molat/offline

Offline-first sync for a Y.Doc: IndexedDB persistence, a reconnecting WebSocket provider and one connection shared by every tab.

## Turning encryption on, or changing the key, for an existing local copy

A local copy written without a key (or with another key) is refused when the provider is given a key, so plaintext and ciphertext never mix. To change that without losing edits the server has not confirmed yet, call `reencryptLocalData` while the document is closed:

```ts
import { reencryptLocalData } from "@molat/offline";

// Plaintext -> encrypted
await reencryptLocalData("doc-1", { from: null, to: newKey });
// Key A -> key B (for example a rotated session key)
await reencryptLocalData("doc-1", { from: keyA, to: keyB });
```

- Both keys are AES-GCM `CryptoKey`s. `from` is `null` for a copy stored without encryption.
- The old records and the old key check are replaced by records sealed with `to` and a new key check in **one IndexedDB transaction**, so a crash leaves the copy readable with `from`.
- Edits not yet confirmed by the server stay unsent, each as its own record; the sync counts are kept. Confirmed updates are merged into records of at most `maxRecordBytes` (default 512 KiB).
- Throws `LocalStoreError`:
  - `unreadable`: `from` is not the key the copy is stored under. Nothing is changed.
  - `in-use`: a provider has the document open (the call takes the document's Web Lock, as the provider does), or Web Locks are not available. Close the editor and try again. A provider that elects its leader without Web Locks, and a copy open through `withLocalCopy` (which takes no lock), cannot be seen, so close those first. A store left open anyway finds the copy cleared on its next write (the swap gives the copy a new id) and stops, rather than writing records under the old key.
  - `unavailable` / `storage-full`: IndexedDB failed; the old copy is untouched.
- Options also take `databaseName`, `indexedDB`, `locks` and `maxRecordBytes` for tests and non-default setups.
- Call it once per document. A copy with no local data is just given the new key.
