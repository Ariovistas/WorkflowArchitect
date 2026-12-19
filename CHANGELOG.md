# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-18

### Added

- **Sign-in and sessions**: local accounts with scrypt hashes, session cookies, CSRF tokens, origin checks, sign-in throttling, a sign-in page and `set-password`.
- **Project membership**: five roles (admin, designer, reviewer, participant, observer), a members page, archive and restore, and 404 for non-members.
- **Review workflow**: a review screen with a behaviour diff apart from layout and label changes, approve and request changes, and publishing bound to the approved digest.
- **BPMN import**: a hardened XML parser (no DTDs or entities, size and depth limits), mapping of the supported subset, optional condition-text mapping, split and join pair inference, automatic layout, dry runs, and an import page.
- **Templates**: purchase request, invoice approval, employee onboarding and leave request, each with matching BPMN samples.
- **Simulation**: saved scenarios, cycle-time histograms, scenarios on a draft revision or a version, and a CSV of the paired comparison.
- **Live updates**: a per-project change feed and server-sent event stream for the inbox, instances and reports, with polling as a fallback.
- **Reports and audit**: observed cycle times, waits per step and role, throughput, completeness notes, CSV exports without data values, a project audit log, and SHA-256 hash chains for every case.
- **Operations**: health, readiness and Prometheus metrics, JSON request logs, `verify`, `backup`, `verify-backup` and `restore`, and `seed-history` for realistic demo data.
- **Task handling**: reassignment by an admin with a reason, instance status filters, and token views in the monitor.
- **Packaging**: a multi-stage Dockerfile (non-root, health check), a hardened compose file, `.env.example`, a Makefile and a GitHub Actions workflow.
- **Tests**: 198 unit and API tests (from 25), 8 Playwright browser tests, ESLint with type-aware rules, and screenshot capture.
- **Docs**: a new README, and API, security model, operations, BPMN subset and testing guides.

### Changed

- The studio is now behind sign-in, with a project-aware navigation bar.
- The designer sends a draft to review instead of publishing it directly.
- The demo grew from 6 to 10 steps, adding BPMN round trip, reports, audit and backup.
- Compiler version 1.0.0.

### Removed

- Identity through the `X-Demo-User` header, except behind `--dev-header-auth` on loopback for development.

## [0.1.0-beta] - 2026-12-17

First beta of WorkflowArchitect.

- Structured process language with typed variables and a guard expression language.
- Four-phase compiler with located diagnostics, semantic and layout digests.
- Token runtime: human tasks, assignments, delay timers, XOR and AND blocks, pause, resume and cancel.
- Seeded discrete-event simulator with paired scenario comparison.
- Node HTTP API with compare-and-swap drafts, two-person publish, idempotent writes and a timer worker.
- Angular studio: projects, designer, simulation, task inbox and instance monitor.
- CLI: demo, serve, validate, simulate, export-bpmn.
