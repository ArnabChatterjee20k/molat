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

/** A clock that moves only when `advance` is called, running each repeating task as often as the time passed allows. */
export interface ManualClock extends Clock {
  advance(ms: number): void;
}

export function createManualClock(start = 0): ManualClock {
  let now = start;
  const tasks = new Set<{ ms: number; next: number; task: () => void }>();
  return {
    now: () => now,
    every(ms, task) {
      const entry = { ms, next: now + ms, task };
      tasks.add(entry);
      return () => void tasks.delete(entry);
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let due: { ms: number; next: number; task: () => void } | undefined;
        for (const entry of tasks) if (entry.next <= end && (!due || entry.next < due.next)) due = entry;
        if (!due) break;
        now = due.next;
        due.next += due.ms;
        due.task();
      }
      now = end;
    },
  };
}
