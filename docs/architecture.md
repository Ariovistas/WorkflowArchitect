# Architecture

```
Angular studio (apps/web) ──HTTP /api/v1 + SSE──▶ node:http API (src/server/app.ts)
        │                                              │
        └── imports src/core for live checks           ├── sessions, CSRF, roles (auth.ts)
                                                       ├── Store: JSON file, atomic write, serialized transactions
                                                       ├── project change feed and SSE stream
                                                       ├── metrics (metrics.ts)
                                                       └── timer worker: tick() fires due timers
src/core: model · canonical · expr · compiler · commands · runtime · simulation
          bpmn (export) · xml + bpmn-import · diff · analytics · fixtures
src/cli:  demo · seed-history · verify · backup · restore · import-bpmn · ...
```

The core is pure TypeScript with no Node or browser APIs, so the studio and the server compile models with exactly the same code. The server is a thin layer that adds identity, permissions, storage and time.

## Flow of a process

1. **Draft.** The studio edits a `ProcessModel` through `applyCommand`, keeps undo history, and compiles on every change in the browser for instant diagnostics. Saving sends `If-Match: "<rev>"`; a stale revision gets `409 stale_draft` with the current revision and its author.
2. **Validate.** The server compiles the saved draft. The semantic digest covers only meaning (nodes, edges, guards, variables); the layout digest covers boxes and lanes.
3. **Review.** The review screen compares the draft with the latest version. `diff.ts` sorts changes into behaviour (guards, routing, assignments, timers, variables, roles) and presentation (labels, positions, lanes), so a reviewer can see at a glance whether anything that runs has changed. A reviewer who did not author the draft approves or asks for changes against a specific semantic digest.
4. **Publish.** The server recompiles and publishes only if the digest still matches what was approved, then stores the compiled IR with the version.
5. **Run.** Starting a case validates inputs against the declared types and runs tokens until they wait on a human task or a timer. Every change appends an event with a sequence number; operator commands can name the sequence they saw, and a stale one is refused.
6. **Simulate.** Any compiled IR can be simulated. Random draws come from streams keyed by (seed, replication, purpose, case, node, activation), so changing capacity does not reshuffle which cases arrive or how long each task takes.
7. **Observe.** `analytics.ts` turns finished and open cases into cycle-time distributions, waits per step and role, and throughput, and says plainly when open cases make the numbers incomplete.

## Import

BPMN files go through `xml.ts`, a small non-validating parser that refuses DTDs and entities and enforces size limits, then `bpmn-import.ts` maps the supported subset onto the model and reports everything else. The result is compiled like any other draft. See [bpmn.md](bpmn.md).

## Live updates

Each write appends a project event (`process.saved`, `instance.changed`, ...). Clients either poll `/events?after=N` or hold an SSE stream that sends `change` events, a `reset` when the client fell too far behind, and `revoked` when the member was removed.

## Audit

Each case's events form a SHA-256 chain: an event's hash covers its body and the previous hash. `verify` walks every chain and recompiles every published version to compare its stored digest. Backups carry a checksum over their contents and are verified before a restore.

## Concurrency rules

- AND branches write into private patches. The join merges them; the compiler refuses models where two branches write the same variable, or one reads what another writes.
- Each task has a `rowVersion`; claim, release and complete can name it and get `409 stale_task` if the task moved on.
- Store transactions run one at a time on a cloned state and commit only if the handler succeeded, so a failed command leaves no partial write.
- Idempotency receipts store the status and body of the first answer per (project, user, key); a different body with the same key is `409 key_conflict`.
