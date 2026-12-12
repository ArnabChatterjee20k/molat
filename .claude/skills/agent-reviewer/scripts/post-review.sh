#!/usr/bin/env bash
# Posts one GitHub review with inline comments, from a payload file the agent writes.
#
# Usage: post-review.sh <owner/repo> <pr-number> <payload.json>
#
# payload.json is the body of POST /repos/{owner}/{repo}/pulls/{n}/reviews:
# {
#   "commit_id": "<head sha the review is for>",
#   "event": "REQUEST_CHANGES" | "COMMENT" | "APPROVE",
#   "body": "<!-- agent-reviewer:review -->\n...summary, tier, verdict...",
#   "comments": [
#     { "path": "src/a.ts", "line": 42, "side": "RIGHT", "body": "<!-- agent-reviewer:finding -->\n..." },
#     { "path": "src/a.ts", "start_line": 40, "line": 44, "start_side": "RIGHT", "side": "RIGHT", "body": "..." }
#   ]
# }
# Lines are new-file line numbers inside the diff's hunks.
# On your own PR, GitHub refuses APPROVE and REQUEST_CHANGES, so they are sent as COMMENT.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"

[ $# -eq 3 ] || { echo "usage: post-review.sh <owner/repo> <pr-number> <payload.json>" >&2; exit 2; }
repo="$1"; num="$2"; payload="$3"
[ -f "$payload" ] || { echo "no such payload: $payload" >&2; exit 2; }

bash "$here/preflight.sh" "$repo"

grep -q 'agent-reviewer:review' "$payload" || echo "warning: review body has no <!-- agent-reviewer:review --> marker; follow-ups will not find it" >&2

me=$(gh api user --jq .login)
author=$(gh pr view "$num" -R "$repo" --json author --jq .author.login)
head=$(gh pr view "$num" -R "$repo" --json headRefOid --jq .headRefOid)

grep -q "\"$head\"" "$payload" || echo "warning: commit_id in the payload is not the current head ($head): new commits were pushed since the review started" >&2

send="$payload"
if [ "$author" = "$me" ] && grep -Eq '"event"[[:space:]]*:[[:space:]]*"(REQUEST_CHANGES|APPROVE)"' "$payload"; then
  send="$(mktemp)"
  sed -E 's/"event"[[:space:]]*:[[:space:]]*"(REQUEST_CHANGES|APPROVE)"/"event": "COMMENT"/' "$payload" > "$send"
  echo "note: $me is the PR author, so the verdict is posted as COMMENT (GitHub rule); state it in the body" >&2
fi

if url=$(gh api -X POST "repos/$repo/pulls/$num/reviews" --input "$send" --jq .html_url 2>"${send}.err"); then
  echo "posted: $url"
else
  cat "${send}.err" >&2
  echo "post failed. If GitHub says a line is not part of the diff, move that comment to a changed line in the same hunk (or into the body) and retry." >&2
  exit 1
fi
