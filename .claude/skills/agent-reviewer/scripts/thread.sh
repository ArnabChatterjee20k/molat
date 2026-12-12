#!/usr/bin/env bash
# Acts on existing review threads (ids and comment ids come from fetch-pr.sh's threads.md).
#
#   thread.sh reply   <owner/repo> <pr-number> <comment-id> <body-file>   reply in that comment's thread
#   thread.sh resolve <thread-id>                                          mark a thread resolved
#   thread.sh reopen  <thread-id>                                          unresolve a thread
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"

cmd="${1:-}"; shift || true
case "$cmd" in
  reply)
    [ $# -eq 4 ] || { echo "usage: thread.sh reply <owner/repo> <pr> <comment-id> <body-file>" >&2; exit 2; }
    bash "$here/preflight.sh" "$1"
    gh api -X POST "repos/$1/pulls/$2/comments/$3/replies" -F body=@"$4" --jq '"replied: " + .html_url' ;;
  resolve|reopen)
    [ $# -eq 1 ] || { echo "usage: thread.sh $cmd <thread-id>" >&2; exit 2; }
    bash "$here/preflight.sh"
    m=$([ "$cmd" = resolve ] && echo resolveReviewThread || echo unresolveReviewThread)
    gh api graphql -F id="$1" -f query="mutation(\$id: ID!) { $m(input: {threadId: \$id}) { thread { id isResolved } } }" \
      --jq '.data[].thread | "\(.id) resolved=\(.isResolved)"' ;;
  *)
    echo "usage: thread.sh reply|resolve|reopen ..." >&2; exit 2 ;;
esac
