#!/usr/bin/env bash
# Builds the smoke app, serves it, and checks the server-rendered HTML. Run from the repo root in CI.
# Server rendering only: hydration is covered by packages/elements/test/frameworks (react.test.tsx).
set -euo pipefail
app=test-support/next-smoke
npx next build "$app"
# Run the next binary itself (not npx), so $! is the server and the trap stops it.
./node_modules/.bin/next start "$app" -p 3123 > "$app/server.log" 2>&1 &
server=$!
trap 'kill $server' EXIT
for _ in $(seq 1 60); do
  if html=$(curl -fsS http://127.0.0.1:3123/); then break; fi
  sleep 1
done
echo "$html" | grep -q '<molat-editor id="notes" aria-label="Notes"></molat-editor>'
echo "$html" | grep -q '<molat-toolbar link-popover="links"></molat-toolbar>'
echo "$html" | grep -q '<molat-slash-menu surface="notes"></molat-slash-menu>'
if grep -iE "error|warn" "$app/server.log"; then exit 1; fi
echo "next-smoke: server-rendered the bare <molat-editor>, with @molat/elements imported in a client component"
# The same job checks the packages as they would be published: installed in new Node, Bun, Vite and Next.js apps.
npm run check:release
