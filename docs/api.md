# API reference

All routes live under `/api/v1`. Bodies are JSON. Errors are `{ "error": { "code": "...", "message": "..." } }` with a matching HTTP status.

## Conventions

| Topic | Rule |
| --- | --- |
| Sign-in | `POST /auth/login` sets an `HttpOnly`, `SameSite=Strict` `wa_session` cookie and returns a CSRF token. |
| CSRF | Every request other than `GET` sends the token in `X-CSRF-Token`. Writes from another origin are refused. |
| Project isolation | A project you are not a member of answers `404`, never `403`, so its existence does not leak. |
| Drafts | `PUT .../draft` needs `If-Match: "<rev>"`. A stale revision gets `409 stale_draft` with the current revision and its author; no `If-Match` gets `428`. |
| Idempotency | Starting an instance and instance commands accept `Idempotency-Key` (up to 128 chars). A retry returns the first answer; the same key with a different body is `409 key_conflict`. |
| Optimistic checks | Task commands can name the task's `rowVersion`, and instance commands the event sequence they saw; a stale one is `409 stale_task` or `409 stale_instance`. |
| Paging | The instance list takes `limit` and `cursor` and returns `X-Total-Count` and, when more remain, `X-Next-Cursor`. The change feed takes `after` (a sequence number) and `limit`. |

## Roles

| Permission | admin | designer | reviewer | participant | observer |
| --- | :-: | :-: | :-: | :-: | :-: |
| Edit drafts, import BPMN | ✓ | ✓ | | | |
| Review and publish (never your own revision) | ✓ | | ✓ | | |
| Start cases | ✓ | ✓ | | ✓ | |
| Pause, resume, cancel, reassign; members; archive | ✓ | | | | |
| See every task, not only your own roles' | ✓ | | ✓ | | ✓ |
| Read reports and audit | ✓ | ✓ | ✓ | ✓ | ✓ |

## Routes

### Health and metrics (no sign-in)

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/health` | status, compiler version, server time |
| GET | `/health/live` | process is up |
| GET | `/health/ready` | store loaded; reports whether the studio files are present |
| GET | `/metrics` | Prometheus text format |

### Sessions and people

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/auth/demo-users` | names for the sign-in hints, empty when hints are off |
| POST | `/auth/login` | `{ username, password }`; throttled per account and per client address |
| POST | `/auth/logout` | ends the session |
| GET | `/auth/session` | current user, CSRF token, memberships |
| GET | `/users`, `/me` | directory and own profile |

### Projects and members

| Method | Path | Notes |
| --- | --- | --- |
| GET, POST | `/projects` | list yours; create (you become admin) |
| POST | `/projects/:p/archive`, `/projects/:p/restore` | admin |
| GET | `/projects/:p/members` | with a revision for concurrent edits |
| PUT, DELETE | `/projects/:p/members/:u` | admin; the last admin cannot be removed; a removed member's live streams close |

### Processes, review and publish

| Method | Path | Notes |
| --- | --- | --- |
| GET, POST | `/projects/:p/processes` | list; create from a template or blank |
| GET | `/projects/:p/templates` | the four templates |
| GET, PUT | `/projects/:p/processes/:id/draft` | read; compare-and-swap save |
| POST | `/projects/:p/processes/:id/validate` | server-side compile with diagnostics and digests |
| GET | `/projects/:p/processes/:id/diff` | behaviour and layout changes against the latest version |
| GET | `/projects/:p/processes/:id/review` | everything the review screen shows |
| POST | `/projects/:p/processes/:id/reviews` | `{ draftRev, semanticHash, decision, comment }`; decision is `approved` or `changes_requested` (comment required); the author gets `403 self_review` |
| POST | `/projects/:p/processes/:id/publish` | `{ draftRev, semanticHash }`; recompiles and refuses if the digest moved |
| GET | `/projects/:p/processes/:id/versions` | published versions with digests |
| GET | `/projects/:p/processes/:id/export` | draft or `?version=N`; `?format=bpmn` for XML, JSON otherwise |
| POST | `/projects/:p/imports` | `{ xml, name?, mapConditionText?, inferPairs?, dryRun? }`; `422 import_rejected` with diagnostics |

### Simulation

| Method | Path | Notes |
| --- | --- | --- |
| GET, POST | `/projects/:p/scenarios` | saved scenarios |
| DELETE | `/projects/:p/scenarios/:id` | |
| POST | `/projects/:p/simulations` | run a scenario on a draft revision or a version; capped by events and time |
| GET | `/projects/:p/simulations`, `/projects/:p/simulations/:id` | results |
| GET | `/projects/:p/simulations/:id/histogram` | cycle-time histogram |
| GET | `/projects/:p/simulations/compare`, `.../compare.csv` | paired comparison of two runs on the same seed |

### Instances and tasks

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/projects/:p/instances` | start a case on a published version; typed inputs |
| GET | `/projects/:p/instances` | `?status=` filter, paged |
| GET | `/projects/:p/instances/:id`, `.../events`, `.../audit` | state, event history, chain verification |
| POST | `/projects/:p/instances/:id/commands` | `pause`, `resume`, `cancel` (with a reason) |
| GET | `/projects/:p/tasks` | every task for roles that can see them all; `?mine=1` for your own roles only |
| POST | `/projects/:p/tasks/:id/claim`, `release`, `complete`, `reassign` | `reassign` is admin only and needs a reason |

### Live updates, reports and audit

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/projects/:p/events` | change feed after a sequence number |
| GET | `/projects/:p/stream` | server-sent events: `change`, `reset`, `revoked`; at most 5 streams per user |
| GET | `/projects/:p/reports/observed` | cycle times, waits per step and role, throughput, completeness |
| GET | `/projects/:p/reports/instances.csv`, `tasks.csv` | no data values, so restricted fields never leave |
| GET | `/projects/:p/audit` | project audit log |

## Example

```sh
BASE=http://127.0.0.1:4170/api/v1
curl -s -c jar -H 'Content-Type: application/json' \
  -d '{"username":"ana","password":"demo-only-password"}' $BASE/auth/login
curl -s -b jar $BASE/projects
```
