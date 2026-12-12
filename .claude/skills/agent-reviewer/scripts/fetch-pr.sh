#!/usr/bin/env bash
# Pulls everything a review needs from GitHub, fresh, every time it runs:
# PR metadata, the diff, checks, earlier reviews, every inline review thread with its replies,
# and the conversation comments. Run it at the start of every review and before every follow-up.
#
# Usage: fetch-pr.sh <pr-url | owner/repo#n | number> [out-dir]
#   With a bare number, the repo is the one of the current directory.
# Writes to out-dir (default: $TMPDIR/agent-review/<owner>-<repo>-<n>) and prints a summary.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"

[ $# -ge 1 ] || { echo "usage: fetch-pr.sh <pr-url | owner/repo#n | number> [out-dir]" >&2; exit 2; }
ref="$1"

case "$ref" in
  https://github.com/*/pull/*)
    repo=$(echo "$ref" | sed -E 's#https://github.com/([^/]+/[^/]+)/pull/.*#\1#')
    num=$(echo "$ref" | sed -E 's#.*/pull/([0-9]+).*#\1#') ;;
  */*#*)
    repo="${ref%#*}"; num="${ref##*#}" ;;
  *)
    repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner); num="$ref" ;;
esac
owner="${repo%/*}"; name="${repo#*/}"

bash "$here/preflight.sh" "$repo"
me=$(gh api user --jq .login)

out="${2:-${TMPDIR:-/tmp}/agent-review/${owner}-${name}-${num}}"
mkdir -p "$out"

gh pr view "$num" -R "$repo" \
  --json number,url,title,body,author,state,isDraft,baseRefName,baseRefOid,headRefName,headRefOid,files,closingIssuesReferences \
  > "$out/pr.json"
gh pr diff "$num" -R "$repo" > "$out/diff.patch"
gh pr checks "$num" -R "$repo" > "$out/checks.txt" 2>&1 || true

# Earlier reviews (all reviewers), oldest first.
gh api "repos/$repo/pulls/$num/reviews" --paginate \
  --jq '.[] | {id, user: .user.login, state, commit_id, submitted_at, body}' > "$out/reviews.jsonl"

# Inline review threads, with resolution state and every reply.
gh api graphql -F owner="$owner" -F name="$name" -F number="$num" -f query='
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line startLine
          comments(first: 50) {
            nodes { databaseId author { login } authorAssociation body createdAt url }
          }
        }
      }
    }
  }
}' > "$out/threads.json"

# Conversation (non-inline) comments.
gh api "repos/$repo/issues/$num/comments" --paginate \
  --jq '.[] | {id, user: .user.login, author_association, created_at, body}' > "$out/issue-comments.jsonl"

# Human-readable thread digest. Threads opened by agent-reviewer carry its marker.
gh api graphql -F owner="$owner" -F name="$name" -F number="$num" -f query='
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line
          comments(first: 50) { nodes { databaseId author { login } authorAssociation body } }
        }
      }
    }
  }
}' --jq '.data.repository.pullRequest.reviewThreads.nodes[] |
  "## thread \(.id)  [\(if .isResolved then "resolved" else "OPEN" end)\(if .isOutdated then ", outdated" else "" end)]  \(.path):\(.line // "?")" +
  (if (.comments.nodes[0].body | contains("<!-- agent-reviewer:finding -->")) then "  (agent-reviewer finding)" else "" end) + "\n" +
  ([.comments.nodes[] | "- comment \(.databaseId) by \(.author.login // "ghost") (\(.authorAssociation)):\n" +
     (.body | gsub("<!--[^>]*-->"; "") | split("\n") | map("    " + .) | join("\n"))] | join("\n")) + "\n"' \
  > "$out/threads.md"

last_sha=$(gh api "repos/$repo/pulls/$num/reviews" --paginate \
  --jq '[.[] | select(.body | contains("<!-- agent-reviewer:review -->"))] | last | .commit_id // empty' | tail -n1)
[ -n "$last_sha" ] && echo "$last_sha" > "$out/last-reviewed-sha" || rm -f "$out/last-reviewed-sha"

head=$(gh pr view "$num" -R "$repo" --json headRefOid --jq .headRefOid)
author=$(gh pr view "$num" -R "$repo" --json author --jq .author.login)
open_ours=$(grep -c 'OPEN.*(agent-reviewer finding)' "$out/threads.md" || true)
total=$(grep -c '^## thread' "$out/threads.md" || true)

cat <<EOF
repo:            $repo
pr:              #$num  ($(gh pr view "$num" -R "$repo" --json title --jq .title))
author:          $author$([ "$author" = "$me" ] && echo "  (you: GitHub will not let you approve or request changes)")
head:            $head
last reviewed:   ${last_sha:-never (first review)}$([ -n "$last_sha" ] && [ "$last_sha" = "$head" ] && echo "  (no new commits)")
threads:         $total total, $open_ours open from agent-reviewer
files written:   $out/{pr.json,diff.patch,checks.txt,reviews.jsonl,threads.json,threads.md,issue-comments.jsonl}
EOF
