# WorkflowArchitect

[![ci](https://github.com/Ariovistas/WorkflowArchitect/actions/workflows/ci.yml/badge.svg)](https://github.com/Ariovistas/WorkflowArchitect/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Angular](https://img.shields.io/badge/Angular-22-DD0031?logo=angular&logoColor=white)
![Node](https://img.shields.io/badge/Node.js-22-339933?logo=node.js&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

**Design a business process on a canvas, prove it is well formed, estimate how it behaves under load, get it reviewed, then run real cases with human tasks, timers and an audit trail.**

WorkflowArchitect is a process studio and workflow engine built from the design plan. A compiler checks every draft before anyone can publish it. A seeded simulator compares staffing scenarios fairly. A second person reviews a clear behaviour diff and publishes it. A token runtime runs the cases, and every change goes into a hash-chained event log that you can verify, back up and restore.

It runs on one laptop with no accounts and no external services. The core, API and CLI have **zero runtime dependencies**. All data is synthetic.

![Designer](docs/screenshots/03-designer.png)

## Contents

- [What it does](#what-it-does)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [A tour of the studio](#a-tour-of-the-studio)
- [The demo](#the-demo)
- [CLI](#cli)
- [Testing](#testing)
- [Project layout](#project-layout)
- [How it compares with the full plan](#how-it-compares-with-the-full-plan)
- [Docs](#docs)

## What it does

| Area | What you get |
| --- | --- |
| **Process language** | A structured, BPMN-inspired graph: start, end, human task, assignment, delay, exclusive (XOR) and parallel (AND) splits with paired joins, typed variables (string, integer, boolean, enum, with `restricted` fields), and a guard language (`amount <= 5000 and approval == "approved"`) parsed into an AST and evaluated without `eval`, with an operation budget and exact integer arithmetic. |
| **Compiler** | Four phases: shape and limits, reachability, structured-region checks (an edge that escapes its parallel block) and dataflow (a read that may have no value, two parallel branches writing the same variable). Each diagnostic names the node or edge and says how to fix it. A **semantic digest** covers meaning only and a separate **layout digest** covers boxes, so moving a box never changes what a reviewer approved. |
| **Designer** | SVG canvas with drag, pan, zoom, palette, inspector, connect mode, undo and redo, a keyboard outline, live diagnostics from the same compiler running in the browser, compare-and-swap saves with a conflict banner, and JSON and BPMN export. |
| **Review and publish** | Two-person rule: the author cannot publish their own revision. The review screen shows a **behaviour diff** (guards, routing, assignments, timers, variables) apart from layout and label changes. Approvals are bound to the digest the reviewer saw, so a later edit voids them. |
| **BPMN import and export** | Restricted BPMN 2.0 round trip. Import refuses DOCTYPE and entities before parsing, reports anything it cannot represent instead of guessing, can map plain condition text into guards on request, infers split and join pairs, and lays out shapes that have no diagram data. A dry run shows the report without saving. |
| **Simulation** | Discrete-event simulator with role queues, service-time distributions and routing weights. Random streams are keyed by case and node, so scenarios A and B see the same random cases and their difference is a fair, **paired comparison**. Saved scenarios, cycle-time histograms and a CSV export. |
| **Runtime** | Human tasks with role checks and row versions; claim, release, complete and reassign; assignments; durable timers that fire exactly once, also after a restart; XOR routing with a default edge; AND forks whose branches keep private writes until the join; pause, resume and cancel with stale-view protection. A guard that cannot be evaluated **blocks** the case instead of guessing. |
| **Live updates** | Server-sent events per project. Inbox, instance monitor and reports update without a refresh and fall back to polling. A member who is removed gets a `revoked` event and the stream closes. |
| **Reports and audit** | Observed cycle times, where work waits per step and role, throughput, a completeness banner while cases are still open, CSV exports that never include data values, and a project audit log. Every case has a SHA-256 event chain that `verify` checks. |
| **Access control** | Session sign-in with scrypt password hashes, `HttpOnly` `SameSite=Strict` cookies, CSRF tokens, a same-origin check on writes, sign-in throttling, five project roles, and project isolation (non-members get 404). |
| **Operations** | Health, readiness and Prometheus metrics endpoints, structured request logs, checksummed backups with `verify-backup` and `restore`, a non-root Docker image with a health check, and a hardened compose file. |

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI["Angular 22 studio<br/>standalone, Signals, zoneless"]
    CC["@wa/core compiler<br/>(live diagnostics)"]
    UI --- CC
  end

  subgraph Server["Node 22 server (no runtime deps)"]
    API["node:http API /api/v1<br/>sessions, CSRF, roles"]
    SSE["SSE stream<br/>per project"]
    W["Timer worker"]
    CORE["src/core<br/>compiler, runtime,<br/>simulator, BPMN, diff"]
    ST[("JSON store<br/>atomic writes,<br/>serialized transactions,<br/>hash-chained events")]
    API --> CORE
    W --> CORE
    CORE --> ST
    API --> SSE
  end

  CLI["CLI<br/>demo, verify, backup,<br/>restore, import-bpmn"] --> CORE
  CLI --> ST
  UI -- "fetch + X-CSRF-Token" --> API
  SSE -- "change / revoked events" --> UI
  M["Prometheus"] -. "/metrics" .-> API
```

The same TypeScript core compiles the model in the browser for instant feedback and again on the server before anything is saved, reviewed or published. The server never trusts the browser's verdict. See [docs/architecture.md](docs/architecture.md) for the data flow and the concurrency rules.

## Quick start

### With Docker

```sh
cp .env.example .env            # then set WA_DEMO_PASSWORD to your own value
docker compose up --build
```

Open http://127.0.0.1:4170 and sign in as `ana` with the password from `.env`. The first start fills a new volume with about ten days of synthetic history, so the reports have something to show.

### With Node.js

Requires Node.js 22 or newer.

```sh
npm ci
npm test               # builds, then runs 198 tests
npm run demo           # the 10-step walkthrough below

npm run web:install    # Angular studio, once
npm run web:build
npm run seed-history -- --data .workflowarchitect-data   # optional: synthetic history
npm run serve          # http://127.0.0.1:4170
```

On a new data folder the server creates demo accounts that share one password. On loopback it defaults to `demo-only-password`; set `WA_DEMO_PASSWORD` to choose your own. A password of your own is required before serving a new data folder beyond `127.0.0.1`.

| Account | Role | Try |
| --- | --- | --- |
| `ana` | admin | design, manage members, operate instances |
| `rui` | reviewer | review the diff and publish |
| `pat` | participant | start cases, fill requests |
| `mo`, `fin` | participant | approve as manager or finance |
| `hana` | designer (onboarding project) | design without publish rights |
| `obs` | observer | read reports and the audit log |

For live reload while you work on the studio, run `npm run serve` in one terminal and `npm --prefix apps/web start` in another; the dev server proxies `/api` to port 4170. `make` targets wrap the same commands (`make install`, `make check`, `make up`).

## A tour of the studio

| | |
| --- | --- |
| ![Sign in](docs/screenshots/01-sign-in.png) **Sign in.** Session cookies and CSRF tokens; demo hints can be turned off. | ![Projects](docs/screenshots/02-projects.png) **Projects.** Start from one of four templates or a blank model, and see review state at a glance. |
| ![Review](docs/screenshots/04-review.png) **Review.** Behaviour changes apart from layout, both digests, and publish bound to what the reviewer saw. | ![Simulation](docs/screenshots/05-simulation.png) **Simulation.** Two scenarios on the same seed, histograms and a paired comparison. |
| ![Instances](docs/screenshots/06-instances.png) **Instances.** Live case monitor with tokens, operator commands and reassignment. | ![Inbox](docs/screenshots/07-inbox.png) **Inbox.** Typed task forms that update live. |
| ![Reports](docs/screenshots/08-reports.png) **Reports.** Observed cycle times, where work waits, live activity and audit. | ![Import](docs/screenshots/09-import.png) **Import BPMN.** Dry run first; every assumption is reported as a warning. |

The screenshots come from `node e2e/run.mjs --project=screenshots` against a freshly seeded server ([docs/screenshots](docs/screenshots) has all ten, including members).

## The demo

`npm run demo` drives the real HTTP API in-process with a virtual clock and writes its outputs to `workflowarchitect-demo-out/`. Abridged:

```
== 2 / Validate: a deliberate mistake
Ana points the review branch past its parallel join and saves revision 2. Compiler: REJECTED
  cross_branch_edge at e_review_done: Edge 'e_review_done' leaves a branch of 'parallel' and enters 'decisionJoin', which does not close that block.
    fix: Route this branch to 'parallelJoin' instead, so every branch of 'parallel' ends at its own join.
A save from an older tab (revision 2) is refused: 409 stale_draft

== 3 / Simulate: manager capacity 1 vs 2 (same seed, paired)
  Paired difference (B - A), same seed:
    mean cycle time: -60.9 min (range -106.7 min to -24.4 min)

== 4 / Review and publish
Ana tries to publish her own revision: 403 self_review
Rui reviews digest sha256:60ea6986b0b7a1df... and publishes version 1

== 5 / Execute: approval path
  +61 s: timer worker fired 1 timer; a second pass fires 0

== 7 / BPMN: round trip and a partner file
  Exported version 1 and imported it again as pr5: semantic digest identical, 0 diagnostics
  A file with a DOCTYPE entity is refused before parsing anything else: 422 xml_doctype

== 8 / Reports and audit
  Audit: 3 event chains all verify; published versions recompile to their stored digests: true
  Editing one stored event by hand breaks the chain at event 4: the event body does not match its hash

== 9 / Backup
  The same backup with one event edited is refused: The backup checksum does not match its contents
```

Outputs: a BPMN export, the paired simulation comparison as CSV, the hash-chained event trace of one case, observed instance and task CSVs, and a checksummed backup.

## CLI

```sh
node dist/src/cli/main.js validate fixtures/models/purchase-request-broken.json   # exit 2, with diagnostics
node dist/src/cli/main.js simulate samples/models/purchase-request.json samples/scenarios/manager-capacity-2.json
node dist/src/cli/main.js import-bpmn samples/bpmn/partner-expense-claim.bpmn --map-conditions --out claim.json
node dist/src/cli/main.js verify --data .workflowarchitect-data
node dist/src/cli/main.js backup --data .workflowarchitect-data --out backup.json
node dist/src/cli/main.js restore backup.json --data .workflowarchitect-data --force
```

Run `node dist/src/cli/main.js --help` for every command. Exit codes: 0 ok, 1 unexpected error, 2 rejected input, 3 integrity problem, 4 usage.

## Testing

| Suite | Count | What it covers |
| --- | --- | --- |
| Unit and API (`npm test`) | 198 | guard language, compiler phases, commands and undo, runtime, simulator, BPMN export and import, XML hardening, diff, analytics, sessions and throttling, store transactions, hash chains, backup and restore, permissions on the API routes, CLI |
| Browser (`npm run e2e`) | 8 | sign-in, two-person publish, self-review refused, starting a case and the manager's task, reassignment, reports and audit, BPMN import, member roles |
| Demo (`npm run demo`) | 10 steps | the whole loop end to end |

CI runs lint, typecheck, tests and the demo, builds the studio, runs the browser tests in Chromium, and builds and smoke-tests the Docker image. See [docs/testing.md](docs/testing.md).

## Project layout

```
src/core/        pure, isomorphic TypeScript shared by the server and the browser
  model.ts         process model types
  expr.ts          guard language: parser, formatter, type checker, evaluator
  compiler.ts      four-phase compiler, diagnostics and digests
  commands.ts      graph editing commands and undo/redo
  runtime.ts       token runtime
  simulation.ts    discrete-event simulator and paired comparison
  bpmn.ts          restricted BPMN 2.0 export
  bpmn-import.ts   BPMN import on a hardened XML parser (xml.ts)
  diff.ts          behaviour vs layout diff for reviews
  analytics.ts     observed reports and histograms
  fixtures.ts      the four process templates
src/server/      node:http API, sessions, store, metrics, seed data
src/cli/         demo, history seeding and operational commands
apps/web/        Angular studio (10 pages)
tests/           node:test suites
e2e/             Playwright browser tests and screenshot capture
samples/         BPMN files, models and scenarios to try
docs/            architecture, API, security, operations, BPMN subset, testing
```

## How it compares with the full plan

| Area | Full plan | Here |
| --- | --- | --- |
| Storage | PostgreSQL with migrations and an outbox | JSON file with atomic writes, serialized transactions, and the same compare-and-swap and idempotency rules |
| Identity | OIDC single sign-on | Local accounts with scrypt hashes, sessions and CSRF; OIDC left for later |
| Language | Loops, sub-processes, message events, service calls | Structured acyclic graphs with human tasks, assignments, timers, XOR and AND |
| Simulation | Calibration from history, worker pool | Seeded, paired, inline with event and time caps; no calibration yet |
| Scale | Horizontal workers with leases | One process, one worker |

Left for later: PostgreSQL, OIDC, loops and sub-processes, calibrating simulations from finished cases, multi-user presence in the designer, and a full accessibility audit.

## Docs

- [Architecture](docs/architecture.md)
- [API reference](docs/api.md)
- [Security model](docs/security-model.md) and [SECURITY.md](SECURITY.md)
- [Operations: configuration, backup and restore](docs/operations.md)
- [Supported BPMN subset](docs/bpmn.md)
- [Testing](docs/testing.md)
- [Changelog](CHANGELOG.md)

## License

MIT. See [LICENSE](LICENSE).

---

Part of [my software portfolio](https://ariovistas.github.io): projects across AI, security, cloud, DevOps, backend and web.
