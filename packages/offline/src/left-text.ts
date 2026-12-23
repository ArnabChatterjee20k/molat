// What a page writes while it is going away. Browsers often drop an IndexedDB write then, and keep a localStorage one.
// The next open moves the text to IndexedDB.

export interface LeftText {
  /** The key of its record in IndexedDB. */
  readonly key: IDBValidKey;
  readonly documentId: string;
  readonly draftId: string | null;
  readonly text: string;
  readonly writeCount: number;
}

function pageStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    // Storage is blocked for this page.
    return null;
  }
}

const prefixOf = (databaseName: string): string => `molat-unsaved/${databaseName}/`;
const nameOf = (databaseName: string, key: IDBValidKey): string => prefixOf(databaseName) + JSON.stringify(key);

/** Does nothing when there is no room: the write to IndexedDB is asked for too, and may still arrive. */
export function leaveText(databaseName: string, { key, ...left }: LeftText): void {
  try {
    pageStorage()?.setItem(nameOf(databaseName, key), JSON.stringify(left));
  } catch (cause) {
    console.warn("unsaved text is too big to keep while the page goes away", cause);
  }
}

export function removeLeftText(databaseName: string, key: IDBValidKey): void {
  pageStorage()?.removeItem(nameOf(databaseName, key));
}

export function textsLeft(databaseName: string): LeftText[] {
  const storage = pageStorage();
  if (!storage) return [];
  const prefix = prefixOf(databaseName);
  const names = Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? "").filter((name) => name.startsWith(prefix));
  return names.flatMap((name) => {
    try {
      const key = JSON.parse(name.slice(prefix.length)) as unknown;
      const { documentId, draftId, text, writeCount } = JSON.parse(storage.getItem(name) ?? "null") as Record<string, unknown>;
      if ((typeof key !== "string" && typeof key !== "number") || typeof documentId !== "string" || typeof text !== "string") return [];
      return [{ key, documentId, draftId: typeof draftId === "string" ? draftId : null, text, writeCount: typeof writeCount === "number" ? writeCount : 0 }];
    } catch {
      // Another database whose name goes on after a slash, or not ours.
      return [];
    }
  });
}
