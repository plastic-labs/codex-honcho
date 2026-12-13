#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

# Use the same self-contained Node artifact for a checkout and a packaged
# install. The staged copy keeps working when the checkout moves or changes.
if [[ -f build.mjs ]]; then
  npm ci
  npm run build
fi
node dist/codex-honcho.mjs install
echo "Restart Codex and review the hooks to enable Honcho."
