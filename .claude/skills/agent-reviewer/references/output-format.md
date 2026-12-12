# Output format

## Finding shape

```json
{
  "path": "src/queue/worker.ts",
  "startLine": 88,
  "endLine": 91,
  "severity": "major",
  "category": "concurrency",
  "title": "Lock released before the job is marked done",
  "body": "If the worker dies between the unlock and the update, a second worker picks the job up and runs it twice.",
  "suggestion": "optional: exact replacement code for lines 88-91"
}
```

- `path`: exactly as in the diff header.
- `startLine` and `endLine`: new-file line numbers, in the same hunk.
- `severity`: `info` | `minor` | `major` | `critical`.
- `category`: `bug` | `security` | `performance` | `concurrency` | `error-handling` | `maintainability` | `testing` | `documentation`.
- `title`: one line, under 80 characters.
- `body`: why it is a problem and what happens at runtime. Markdown, no headings. One or two sentences.
- `suggestion`: code only, never prose. It replaces lines startLine..endLine verbatim, so it must be the
  complete, correctly indented replacement that still compiles (every block it opens must close). No code
  fences or explanatory comments. Omit it unless the fix is small, local, and certain.

## Report to the user

```markdown
## Review: <what was reviewed: PR #n / branch x vs main / uncommitted changes>

**Summary.** 2–4 sentences on what the change does. No judgement, no findings.

**Walkthrough**
- `path/a.ts`: one short line on what changed
- `path/b.ts`: …

### Findings (N)
1. **[major · concurrency]** Lock released before the job is marked done: `src/queue/worker.ts:88-91`
   If the worker dies between the unlock and the update, a second worker picks the job up and runs it twice.
   <details><summary>Suggested change</summary>

   ```ts
   …
   ```
   </details>

### Earlier findings
- Resolved: <title>, `path:line`
- Dismissed: <title>, one sentence on why

**Tier: B**: <one-sentence reason, naming the finding that caps it>
**Verdict: request changes**

<sub>Dropped by verification: <title> (<reason>) · Below minSeverity: n · Over maxComments: n</sub>
```

If nothing survived: say what you checked, give tier S, and say approve (or comment, per config). For a
change to retry, lock, or queue code, name in the tier reason the concrete failure you walked through.
