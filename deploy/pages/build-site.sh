#!/usr/bin/env bash
# Builds the site as GitHub Pages serves it: site/ with the built demos inside it.
# Usage: deploy/pages/build-site.sh <new folder>
# The builds use relative asset URLs, so the site works from any folder, such as /molat/.
set -euo pipefail
out=$(realpath -m "$1")
cd "$(dirname "$0")/../.."

npm run build -w @molat/landing-demo
npm run build -w @molat/writer
# No molat-server behind this site, so the embeds page needn't look for one.
MOLAT_WITHOUT_SERVER=1 npm run build -w @molat/playground

mkdir -p "$out"
cp -R site/. "$out"
# The setup prompt, and a Markdown copy of every docs page.
node deploy/pages/agent-files.ts "$out"
# The landing page's live demo: site/assets/landing.js loads demo/live-demo.js.
mkdir "$out/demo" "$out/writer" "$out/playground"
cp -R apps/landing-demo/dist/. "$out/demo"
cp -R apps/writer/dist/. "$out/writer"
cp -R apps/playground/dist/. "$out/playground"
