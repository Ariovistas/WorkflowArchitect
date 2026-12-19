# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 1.0.x | yes |
| 0.1.0-beta | no |

## Reporting a problem

Please report security problems privately through GitHub's **Report a vulnerability** button on this repository's Security tab, not in a public issue. Include the version, what you did, what happened and, if you can, a small reproduction. I will acknowledge the report and keep you updated while a fix is prepared.

## Scope and deployment notes

WorkflowArchitect is a portfolio project and has not had an external security review. It is meant for your own machine or a private network, with synthetic data.

- The server binds to `127.0.0.1` by default, and the compose file publishes the port on `127.0.0.1` only.
- Set your own `WA_DEMO_PASSWORD` before the first start. The container refuses to start without one, and the server refuses to create a new data folder beyond loopback with the default.
- Set `WA_DEMO_HINTS=0` and `WA_SECURE_COOKIES=1` (behind HTTPS) for anything beyond a demo.
- `--dev-header-auth` trusts an `X-Demo-User` header and is refused off loopback. Never use it on a shared machine.

## What is in place

Session sign-in with scrypt hashes, `HttpOnly` `SameSite=Strict` cookies, CSRF tokens and an origin check on writes; sign-in throttling; project isolation; a two-person rule for publishing bound to a semantic digest; a guard interpreter with no `eval`; an XML parser that refuses DTDs and entities and enforces limits; CSV formula escaping; restricted variables kept out of views and exports; hash-chained case events; and a non-root, read-only container. Details are in [docs/security-model.md](docs/security-model.md).

All accounts, people, amounts and passwords in this repository are synthetic test values.
