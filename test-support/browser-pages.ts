// Pages of one browser, for tests in Node: each has its own window, and lets go of its Web Locks when it is gone.
export class BrowserPages {
  private readonly held = new Map<string, () => void>();
  private window = new EventTarget();
  private readonly document = { visibilityState: "visible" };

  /** What to put on `globalThis` (`vi.stubGlobal`) while a test runs. */
  globals(): Record<string, unknown> {
    const { held } = this;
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
    return { navigator: { locks, onLine: true }, window: this.window, document: this.document };
  }

  /** The user switches to another tab. */
  hide(): void {
    this.document.visibilityState = "hidden";
    this.window.dispatchEvent(new Event("visibilitychange"));
    this.document.visibilityState = "visible";
  }

  /** The pages open now crash: nothing is told, and what they held is free. */
  crash(): void {
    for (const letGo of this.held.values()) letGo();
  }
}
