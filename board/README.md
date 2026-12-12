# Board

The task board lives in files, not on GitHub Projects.

- One issue is one file: `board/issues/NNNN-short-slug.md`.
- Its frontmatter holds the state:

  ```yaml
  ---
  id: 7
  title: Engine: operations and transactions
  status: backlog        # backlog | in-progress | in-review | done
  parent: 1              # optional: the parent issue's id
  owner: agent-engine    # who is working on it
  branch: feat/engine-ops
  pr: https://github.com/ArnabChatterjee20k/molat/pull/3
  ---
  ```

- The body holds the problem, the agreed solution, the definition of done, and later the outcome.
- Agents edit **only their own issue's file**, and change its `status` as work moves along. The coordinator keeps `BOARD.md` (the overview) up to date, so parallel branches don't conflict on it.
- A finding that's out of scope becomes a new issue file in the same PR, and its id goes in the reply that defers it.
