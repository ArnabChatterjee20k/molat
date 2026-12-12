#!/usr/bin/env bash
# Stops the review unless the GitHub CLI is installed, logged in, and can read the repository.
# Usage: preflight.sh [owner/repo]
set -euo pipefail

fail() {
  echo "PREFLIGHT FAILED: $1" >&2
  echo "Do not start the review. Ask the user to run:  ! gh auth login   (then retry)" >&2
  exit 1
}

command -v gh >/dev/null 2>&1 || fail "the GitHub CLI (gh) is not installed: https://cli.github.com"
gh auth status >/dev/null 2>&1 || fail "gh is not logged in"

login=$(gh api user --jq .login 2>/dev/null) || fail "gh is logged in but its token cannot call the API (expired or revoked?)"

if [ $# -ge 1 ] && [ -n "$1" ]; then
  gh repo view "$1" --json nameWithOwner >/dev/null 2>&1 || fail "logged in as $login, but cannot read $1"
fi

echo "gh OK: logged in as $login"
