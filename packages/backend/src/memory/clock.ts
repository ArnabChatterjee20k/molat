/** Time as a backend sees it: the current time, and a repeating task. Injected so tests can move time forward. */
export interface Clock {
  now(): number;
  /** Runs `task` every `ms` until the returned function is called. */
  every(ms: number, task: () => void): () => void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  every(ms, task) {
    const timer = setInterval(task, ms);
    (timer as { unref?: () => void }).unref?.();
    return () => clearInterval(timer);
  },
};
