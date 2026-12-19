# Testing

## Unit and API tests: 198

```sh
npm test          # TypeScript build, then node --test over dist/tests
npm run lint      # ESLint with type-aware rules
npm run typecheck
```

The tests use only `node:test`. API tests start the real server in-process on a random port with a temporary data folder and a virtual clock, so timers and history are deterministic.

| File | Covers |
| --- | --- |
| `core.test.ts` | guard language, compiler phases, digests, editing commands and undo |
| `runtime.test.ts` | token runtime: routing, AND joins, timers, blocked guards |
| `simulation.test.ts` | seeded streams, paired comparison, caps |
| `templates.test.ts` | the four templates compile, simulate, run and round-trip through BPMN |
| `xml.test.ts` | the hardened XML parser: DOCTYPE, entities, limits, namespaces |
| `bpmn-import.test.ts` | element mapping, condition mapping, pair inference, auto layout, refusals |
| `diff.test.ts` | behaviour changes kept apart from layout and label changes |
| `analytics.test.ts` | observed reports, histograms, CSV escaping |
| `chain.test.ts` | per-case hash chains and tamper detection |
| `store.test.ts` | atomic writes, transactions, schema upgrade, backup and restore |
| `auth.test.ts` | scrypt, sessions, CSRF, origin checks, throttling |
| `server.test.ts` | the original end-to-end API flow |
| `api-collab.test.ts` | members, roles, project isolation, review and publish, imports, scenarios |
| `api-ops.test.ts` | instances, tasks, reassignment, idempotency, live stream, reports, audit, metrics |
| `cli.test.ts` | CLI commands and exit codes |

## Browser tests: 8

The Playwright suite in `e2e/` seeds a fresh data folder, starts the built server on port 4199 and drives Chromium.

```sh
npm run web:build
npm --prefix e2e ci
(cd e2e && npx playwright install --with-deps chromium)
npm run e2e
```

It checks sign-in and the session guard, two-person publish, that an author cannot approve their own revision, starting a case and the manager's task, reassignment with a reason, reports and the audit trail, BPMN import, and member role changes.

`node e2e/run.mjs --project=screenshots` regenerates the images in `docs/screenshots/`.

## Demo

`npm run demo` runs the full loop against the real API and exits non-zero if a request it expects to succeed fails.

## CI

`.github/workflows/ci.yml` runs four jobs: lint, typecheck, tests and demo; the studio build; the browser tests; and a Docker build with a smoke test of the health endpoint, the studio page and the non-root user.
