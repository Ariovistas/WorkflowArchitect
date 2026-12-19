# Operations

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `WA_PORT` | `4170` | port to listen on |
| `WA_HOST` | `127.0.0.1` | bind address; the container sets `0.0.0.0` and compose publishes it on `127.0.0.1` only |
| `WA_DATA_DIR` | `.workflowarchitect-data` | folder that holds `workflowarchitect.json` (`/data` in the container) |
| `WA_STATIC_DIR` | the studio build in `apps/web/dist` | folder served at `/` |
| `WA_DEMO_PASSWORD` | `demo-only-password` on loopback | password of every seeded demo account in a **new** data folder; required beyond loopback and in the container |
| `WA_DEMO_HINTS` | on | `0` hides the demo account names on the sign-in page |
| `WA_SECURE_COOKIES` | off | `1` marks the session cookie `Secure`; turn on behind HTTPS |
| `WA_LOG` | on | `0` stops the JSON request log lines |
| `WA_SEED_HISTORY` | `0` | container only: `1` fills a new volume with synthetic history on first start |
| `WA_SEED_DAYS` | `10` | container only: how many days of history to seed |

`serve` also takes `--port`, `--host`, `--data`, `--static`, `--no-demo-hints`, `--quiet` and `--dev-header-auth` (an `X-Demo-User` header for local development, refused off loopback).

## Running in Docker

```sh
cp .env.example .env     # choose your own WA_DEMO_PASSWORD
docker compose up --build -d
docker compose logs -f
```

The image runs as user `wa` (uid 10001) with a read-only root file system, a `/tmp` tmpfs, all capabilities dropped and `no-new-privileges`. State lives in the `wa-data` volume. The health check calls `/api/v1/health/ready`.

Any CLI command runs in the container too:

```sh
docker compose exec workflowarchitect node /app/dist/src/cli/main.js verify --data /data
```

## Health and metrics

- `GET /api/v1/health/live`: the process is up.
- `GET /api/v1/health/ready`: the store is loaded; also says whether the studio files are present.
- `GET /api/v1/metrics`: Prometheus text format.

| Metric | Type |
| --- | --- |
| `workflowarchitect_http_requests_total{method,route,status}` | counter |
| `workflowarchitect_http_request_ms{route}` | histogram |
| `workflowarchitect_login_total{outcome}` | counter (`ok`, `failed`, `throttled`) |
| `workflowarchitect_imports_total{outcome}` | counter |
| `workflowarchitect_instances_started_total` | counter |
| `workflowarchitect_task_commands_total{op}` | counter |
| `workflowarchitect_timers_fired_total` | counter |
| `workflowarchitect_simulation_ms` | histogram |
| `workflowarchitect_instances`, `workflowarchitect_open_tasks`, `workflowarchitect_pending_timers`, `workflowarchitect_live_streams` | gauges |

Route labels use the route pattern (`/projects/:p/tasks`), never raw ids.

## Data, backup and restore

The store is one JSON file written with mode `0600` through a temporary file and an atomic rename. Transactions run one at a time on a copy and commit only when the handler succeeds. Older schema versions are upgraded on load, and the old file is kept as `workflowarchitect.json.schemaN.bak`.

```sh
CLI="node dist/src/cli/main.js"
$CLI verify --data .workflowarchitect-data                 # keys, digests, event chains, timers
$CLI backup --data .workflowarchitect-data --out wa.json   # checksummed, sessions left out
$CLI verify-backup wa.json                                 # touches no data
$CLI restore wa.json --data .workflowarchitect-data --force
$CLI set-password ana --data .workflowarchitect-data       # reads the new password from stdin
```

Stop the server before `restore` and `set-password`. `restore` verifies the backup first and refuses a file whose checksum or event chains do not match. Exit code 3 means an integrity problem.

## Retention

Each project keeps its newest 5,000 change-feed events. A client that falls behind sees `gap: true` and reloads. Case event histories are kept whole, since they form the audit chain.
