#!/bin/sh
# Container entrypoint. "serve" (the default) starts the API and studio; anything else is passed to the CLI.
set -eu
cli="node /app/dist/src/cli/main.js"

if [ "${1:-serve}" = "serve" ]; then
  if [ -z "${WA_DEMO_PASSWORD:-}" ]; then
    echo "Set WA_DEMO_PASSWORD (see .env.example) before starting the container." >&2
    exit 4
  fi
  # Optional: fill a brand-new data volume with ten days of realistic history for a demo.
  if [ "${WA_SEED_HISTORY:-0}" = "1" ] && [ ! -f "${WA_DATA_DIR}/workflowarchitect.json" ]; then
    $cli seed-history --data "${WA_DATA_DIR}" --days "${WA_SEED_DAYS:-10}"
  fi
  exec $cli serve
fi
exec $cli "$@"
