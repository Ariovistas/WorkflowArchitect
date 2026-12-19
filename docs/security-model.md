# Security model

WorkflowArchitect is a portfolio project. It is built with care, but it has not had an external review. Run it on your own machine or a private network with synthetic data.

## Identity and sessions

- Local accounts with passwords hashed by scrypt from `node:crypto`, a random salt per user, and a constant-time comparison.
- Sign-in sets a random session cookie (`HttpOnly`, `SameSite=Strict`, `Path=/`, eight-hour lifetime, `Secure` when `WA_SECURE_COOKIES=1`). Only a SHA-256 of the session id is stored.
- Failed sign-ins are throttled per account and per client address, with the same error text whether the account exists or not.
- Backups leave sessions out.

## Requests

- Every write needs the session's CSRF token in `X-CSRF-Token`, and a request with a foreign `Origin` is refused (`403 bad_origin`).
- Responses carry a strict Content-Security-Policy, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`.
- Bodies are size-limited JSON. Strings, lists and models have length caps that the compiler and the API enforce.

## Authorization

- Five project roles (admin, designer, reviewer, participant, observer); see the table in [api.md](api.md).
- A non-member gets `404` for everything in a project.
- The author of a draft can never review or publish it, and publishing is bound to the semantic digest that the reviewer approved.
- A task can only be completed by someone who holds its task role, unless an admin reassigns it with a recorded reason.
- Removing a member closes their live streams at once.

## Untrusted input

- **Guards** are parsed into an AST and evaluated by a small interpreter with an operation budget and a depth limit. There is no `eval` or `Function`, and integer arithmetic is exact.
- **BPMN files** go through a purpose-built XML parser that refuses `DOCTYPE` and `ENTITY` declarations before reading anything else, never resolves external references, and caps size (2 MiB), depth (32), elements (20,000), attributes (64 per element) and text (64 KiB). Anything outside the supported subset is reported, never guessed.
- **CSV exports** neutralise cells that start with `=`, `+`, `-` or `@`, and never include case data values.

## Data

- Variables marked `restricted` are kept out of task lists, instance views and exports.
- Every case has a SHA-256 hash chain over its events. `verify` and the reports page check it, and a hand edit breaks the chain at that event.
- The data file is written with mode `0600`.

## Container

Non-root user, read-only root file system, no capabilities, `no-new-privileges`, port published on `127.0.0.1` only, and no default password: the container refuses to start without `WA_DEMO_PASSWORD`.

## Known limits

- Sign-in throttling is in memory and resets on restart.
- There is no OIDC, multi-factor sign-in or password reset flow.
- One process holds the store; running two servers on the same data folder is not supported.
