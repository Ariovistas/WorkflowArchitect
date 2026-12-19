#!/usr/bin/env sh
# Build and run the end-to-end procurement demo. Synthetic data, loopback only.
set -eu
cd "$(dirname "$0")/.."
npm run build
node dist/src/cli/main.js demo --out workflowarchitect-demo-out
