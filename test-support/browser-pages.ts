// Pages of one browser, for tests in Node: they share localStorage and Web Locks, which a page lets go of when it is gone.
export class BrowserPages {
  private readonly held = new Map<string, () => void>();
  private window = new EventTarget();
  private readonly document = { visibilityState: "visible" };

  private readonly stored = new Map<string, string>();

  /** What to put on `globalThis` (`vi.stubGlobal`) while a test runs. */
  globals(): Record<string, unknown> {
    const { held, stored } = this;
    const localStorage = {
      get length() {
        return stored.size;
      },
      key: (index: number) => [...stored.keys()][index] ?? null,
      getItem: (name: string) => stored.get(name) ?? null,
      setItem: (name: string, value: string) => void stored.set(name, value),
      removeItem: (name: string) => void stored.delete(name),
    };
    const locks = {
      async request(name: string, _options: { ifAvailable: true }, use: (lock: object | null) => unknown): Promise<void> {
        await Promise.resolve();
        if (held.has(name)) return void (await use(null));
        await new Promise<void>((letGo) => {
          held.set(name, letGo);
          void Promise.resolve(use({})).then(() => letGo());
        });
        held.delete(name);
      },
    };
    return { localStorage, navigator: { locks, onLine: true }, window: this.window, document: this.document };
  }

  /** The user switches to another tab. */
  hide(): void {
    this.document.visibilityState = "hidden";
    this.window.dispatchEvent(new Event("visibilitychange"));
    this.document.visibilityState = "visible";
  }

  /** The user reloads or closes the page. */
  leave(): void {
    this.window.dispatchEvent(new Event("pagehide"));
    this.crash();
  }

  /** The names of what pages left in localStorage. */
  leftHere(): string[] {
    return [...this.stored.keys()];
  }

  /** The pages open now crash: nothing is told, and what they held is free. */
  crash(): void {
    for (const letGo of this.held.values()) letGo();
  }
}
