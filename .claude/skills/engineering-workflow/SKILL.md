---
name: engineering-workflow
description: How to run engineering work end to end in the Molat repo: track tasks in GitHub Issues, hand them to subagents, open small tested PRs with plain-language descriptions, follow CI and review findings until the PR is clean, and debug with evidence (reproduce first, red → green). Use for any coding, bug-fixing, auditing or PR work in this repo, and when coordinating subagents across several PRs.
---

# Engineering Workflow

The goal is not to open a PR. The goal is to do the thing correctly. More code is not better code.

## 1. Task queue: track, pick, delegate

- Track all work in **GitHub Issues** on this repo. Anything you need to do or keep track of goes there as an issue. The user may waive this for a task; follow that.
- One issue = one unit of work: one PR, finding or problem, with its description and solution attached.
- Split big tasks into sub-issues; each one names its parent issue (`Parent: #N`) in its body.
- Before filing, search existing issues (`gh issue list --search`). If one exists, reference it instead of filing a duplicate.
- Move the issue as it progresses with its status label: `status: backlog` → `status: in-progress` → `status: in-review`, and close it when the PR merges (put `Closes #N` in the PR body so GitHub closes it). Also label priority (`P0`–`P3`) and area (`area: <name>`: a package or a topic such as `repo` or `docs`; see `gh label list`). A stacked PR doesn't close its issue when it merges into its parent branch, because GitHub only closes issues on merges into `main`: leave the issue `status: in-review` until the stack reaches `main`.
- Hand tasks to subagents to get more done at once.

### Subagent brief

Every brief includes:

- the GitHub issue number and the goal;
- what is already ruled out;
- the worktree path and branch to use;
- the definition of done (§5) and the disclosure rules (§6);
- no force-push, and the co-author line to use;
- the hand-back format (§11).

A brief that leaves one of these out is the most common reason an agent stalls or hands back early.

## 2. Design: the smallest change that solves it

- Before committing to an approach, look for a simpler one.
- Before pushing, list every new class, process, migration, index, schema change, env var and file in the diff, and justify each one in a line. Remove anything the issue didn't need.
- New processes, migrations, schema or index changes count as design changes: state them up front in the PR or report, don't slip them in.
- Don't create a class unless it is a domain concept. Prefer a private function in the module that uses it.
- Know where the code runs (Node, browsers, workers, server) and make sure the change does the right thing on each.

## 3. Naming

Names do most of the work comments would do. For every new name:

1. Describe the thing in one plain sentence to its reader: what it is, not how it works. Name it from that sentence. If the sentence is hard to write, the design is the problem.
2. Search the module and layer for a term that already exists for the idea, and reuse it.
3. Don't put the mechanism or history in the name (no `Atomic`, `Map`, `Closure`, `new`, `legacy`, `v2`).
4. A boolean or flag reads as a true fact about one thing (`docChanged`, `isActive`).
5. Read it at the call site. A newcomer should guess its type and meaning without opening the definition. If it needs a comment to explain, rename it.
6. When the choice isn't obvious, show two or three candidates with a line of reasoning each, then pick one.

Red flags: `Helper`, `Utils`, `Manager`, `Data`, `Info`; repeating the enclosing context; negated booleans; a unit that is neither in the name nor an established convention.

A rename is done only when it covers every call site, doc, test name and the PR description.

## 4. Testing

- Every change ships with tests. Every bug fix ships with a regression test.
- Let CI run tests that don't need to run locally: push the branch, open the PR and watch CI.
- Run tests locally when debugging or auditing needs it, and use the narrowest command that answers the question (`npx vitest run packages/<name>`).
- If CI can't run the regression test, still run it locally and attach its real red and green output to the PR.
- Never paste approximate test output. Real runs only; say plainly what couldn't be reproduced.

## 5. Branches, commits, PRs and reviews

### Branches and commits

- Always work on a new branch. Never commit straight to `main`.
- Keep commits small and focused. Never force-push a pushed branch.
- Use the co-author line from the current session's instructions.
- One worktree per PR or agent. Never run `checkout`, `pull`, `merge` or `reset` in a worktree another agent is working in; read it with `git show` or `git grep` instead.
- After pushing, confirm the PR head matches your local commit before replying "pushed".

### PR description

The description explains the change to a reviewer who has not read the code. Start with "Stacked on #<n>." when the PR is stacked. Then these sections, skipping any that do not apply:

- **Issue / Description**: what is wrong or missing, and `Closes #N` for its issue.
- **Solution**: what changed and why this approach.
- **Schema**: every database or storage schema change: attributes, indexes, migrations, whether a migration can run twice safely.
- **Interfaces**: every new class, interface or public function: where it lives (short file tree), its signature, a short usage example, and how a future implementation plugs in when that's the point of it.
- **Environment variables**: a table of every new env var: variable, purpose, default, where it is set, and what happens when it is missing.
- **Known open points**: limits or follow-ups, stated plainly, each with its GitHub issue.
- **Tests**: what covers the change, including the regression test and the red run that proved it.
- **Benchmarks**: only when performance is affected.

Write for a human reader. Comments in code are one short, plain line; long explanations go in the PR.

Keep the description true to the current head. After a rename or a design change, update every name in it, and check each path it cites exists on the branch.

### Definition of done

A PR is not done until all of these are true on the current head:

- CI is green, or every failure is proven to be infra and has been re-run.
- A review has been run with the **`agent-reviewer` skill** on the current head and graded **S-tier** (only info-level findings left open). Every finding is fixed or answered with evidence, and the verdict is posted on the PR as a comment. Anything below S means another fix-and-review round. UI changes also get a review against `emil-design-eng` (Before / After / Why table).
- That S-tier review is an **independent** one: a fresh reviewer that didn't write the PR, whose comment starts with `<!-- molat-independent-review head=<SHA> tier=<tier> -->`. Builders may run `agent-reviewer` on their own work, but never write that marker; a self-review doesn't count toward done.
- Every "out of scope" item has a GitHub issue, linked in the PR.
- The issue has the `status: in-review` label and the PR body says `Closes #N`.

An agent does not hand back before this unless it is blocked (see §9). The one exception is the independent review: the coordinator starts it after the builder hands back, so a builder hands back once CI is green and its own `agent-reviewer` pass is S. "CI still running, check on your side" is not a hand-back.

### Monitoring

The coordinator owns monitoring, not the subagents. Poll by time, emit only events that need action (new head, CI failing or finishing, a new review finding), and act on every event in the same turn.

### Replying to every finding

For every finding, from a human, a bot or a review skill:

1. **Verify it.** Is it correct for this code?
2. **If it's valid**, fix it, push the fix and say what changed.
3. **If it's not valid**, explain why with evidence.

Before posting a rebuttal, check every factual claim in it against code, config or docs. If a finding is real but out of scope, file the GitHub issue in the same step and link it. If an earlier reply turns out to be wrong, post a correction.

## 6. Disclosure: security work in public

- Public PRs, commits, comments and branch names describe the behavior neutrally: what was wrong and what changed. No attack narrative, and none of the words hijack, attacker, takeover, exploit or victim.
- Impact, reproduction steps and exploit details go only in a private note to the user, never in the repo.

## 7. Debugging and fixing issues

- **Reproduce first.** No fix before the bug has been seen happening.
- **Red → green.** Write a test that fails because of the bug (red), then fix it so the test passes (green). That test stays as the regression guard.
- **Evidence before conclusions.** Don't name a root cause you can't back with evidence: logs, a failing test, a timeline of what happened and in what order.
- Explain it in plain language. Keep going until the root cause is proven.

## 8. Decisions and reviewer conflicts

- In a disagreement, judge on correctness and evidence, not on who said it.
- Any behavior change made because of a decision or review must have a regression test.

## 9. Autonomy: decide, don't ask

Decide these yourself. State the decision and the reason in the PR or report, and keep going: implementation choices within the agreed design, naming, error codes, test strategy, internal defaults, fixing valid review findings.

Ask the user only for: merging to `main`; customer-visible behavior that wasn't in the agreed design; new processes, migrations or schema not in the agreed design; security trade-offs and auth changes; anything destructive or irreversible, or anything that conflicts with an earlier instruction. When you ask, give one recommendation and the default you'll take, and keep working on everything that doesn't depend on the answer.

## 10. Repo conventions

Follow `AGENTS.md`. In particular: nothing from Tiptap or ProseMirror; only `packages/elements` imports `@ui-sdk/*`; the engine has no DOM; contract changes are called out under "Interfaces".

## 11. Reporting

- Report on state changes only: PR opened, CI finished, a new review finding, a decision needed.
- Hand-back format: PR URL, SHAs, what changed, red and green evidence, CI result, review verdict, findings still open (with the reason for each), and decisions made on your own.
