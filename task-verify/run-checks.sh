#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

node --expose-gc task-verify/acceptance.mjs
node --expose-gc task-verify/bench.mjs --strict
node --expose-gc task-verify/memory-bench.mjs --strict

if [ -d "examples/seat-assistant/node_modules/socket.io" ]; then
  node examples/seat-assistant/e2e.mjs
  node examples/seat-assistant/e2e-multi-tab.mjs
else
  echo "SKIP  Socket.IO v4 end-to-end (run: npm --prefix examples/seat-assistant install)"
fi

echo "SEAT ASSISTANT CHECKS OK"
