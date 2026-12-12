# Retry, requeue, lock, and dedupe changes

When the diff touches retry, requeue, reap, redelivery, dedupe, lease, claim, or lock code, trace one item
across two attempts before you sign off. Client guards count too: a module-level Set, a sessionStorage or
localStorage flag, or a React ref.

Check:
- **What a retry rebuilds:** ids, timestamps, attempt counters, TTLs. Does each new limit still trip on
  the field it reads? A max-age that reads a timestamp reset on every requeue is not a max age. An
  attempt limit that is never incremented never fires.
- **Who owns a shared marker:** cleanup after the lock is released, or a delete not scoped to its owner
  (no token or compare-and-delete), can wipe a successor's claim.
- **TTLs:** compare the lock TTL with the claim TTL and with how long the work can run.
- **Sibling paths:** when a new bound covers only one recovery or retry path in a function, report a
  sibling path that can still reach the outcome the bound was added to stop.
- **Do not over-report:** a path that never reaches the work is fine. A reservation recovered before any
  handler runs is not a stranded job when reserve and claim happen in the same call.
- **Fallbacks:** does the fallback fail the same way as the primary (the same connection or state)? Is the
  rest of the batch still handled?
- **Markers written early:** when a sent, claimed, or dedupe marker is written before the guarded call
  succeeds, every failure path has to clear it, including an onError that only shows a toast. Otherwise
  a failed send never retries.
- **Mitigation:** another bound that limits the damage (a max attempt count, or a manual retry that still
  works) makes the bug minor, not noise.

Before grading S on such a change, walk one concrete failure: the worker killed after the claim, the lock
expiring mid-callback, the same message stranded twice, or the guarded call failing after the marker is
written. Report it if the code does the wrong thing. If it holds, name that failure in the tier reason,
not in the summary.
