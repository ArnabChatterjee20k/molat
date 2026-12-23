import type { Clock } from "@molat/backend/memory";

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
