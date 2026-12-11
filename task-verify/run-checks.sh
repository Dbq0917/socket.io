#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

if ! command -v node >/dev/null 2>&1; then
  for candidate_dir in "$HOME/.local/bin" /home/feedback/.local/bin /usr/local/bin /usr/bin; do
    if [ -x "$candidate_dir/node" ]; then
      export PATH="$candidate_dir:$PATH"
      break
    fi
  done
fi

node --version

node --expose-gc task-verify/acceptance.mjs
node --expose-gc task-verify/bench.mjs --strict
node --expose-gc task-verify/memory-bench.mjs --strict

if [ -d "examples/collaborative-board/node_modules/socket.io" ] &&
   [ -d "examples/collaborative-board/node_modules/socket.io-client" ]; then
  node examples/collaborative-board/e2e.mjs
  node examples/collaborative-board/e2e-http.mjs
else
  echo "Installing optional Socket.IO v4 end-to-end dependencies..."
  npm --prefix examples/collaborative-board install --no-audit --no-fund
  node examples/collaborative-board/e2e.mjs
  node examples/collaborative-board/e2e-http.mjs
fi

echo "COLLABORATIVE BOARD CHECKS OK"
