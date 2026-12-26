# KeepSave 0.1.0 · Rust secret write candidate

**26 December 2026 · Feature branch for review.** This candidate extends the internal vault on `develop` at `4115de3`. The shared application version is 0.1.0. Use the exact feature commit and artifact checksums to identify a build. This is an untagged review package, with production traffic unchanged.

## What reviewers can try

- Create a secret with `POST /api/v1/projects/{id}/secrets` and update the value with `PUT /api/v1/projects/{id}/secrets/{secretId}`. Both operations are opt-in. See [server setup, roles and rollback](../../backend-rust/README.md#secret-creation-and-updates).
- Submit the same observed revision from two clients. A single write should commit. The stale request should receive HTTP 409 with no extra history, audit entry or job. Older clients can omit the revision, which allows an unconditional save.
- Read the values through Go and Rust before and after a Go key rotation. Each committed change appends an immutable revision, one chained audit event and one local delivery job. The database contains matching encrypted data in the current row and its journal entry.
- Check the dashboard using the local write proxy. It masks values, reports a stale save, and asks the operator to check current state after an interrupted response. It never automatically replays a write.

## Candidate boundary

Rust serves selected operations on loopback. PostgreSQL, tracked RS256 sessions and the existing Go key hierarchy are required. The writer uses a separate login and the local value profile's owner-only binary key file. Only use synthetic data and disposable keys when evaluating this candidate. The static frontend build expects a same-origin API. The Vite route switches apply during development. Keep private settings and credentials outside the release directory and the browser build.

Go still owns login, schema migrations, credential issuance, deletion, restore, rotation and promotion. The dedicated write login can use the active wrapped key, advance the audit head and request a constrained encrypted change. Treat it and the application host as trusted. Duplicate live names retain Go's current HTTP 500 behavior. A failed connection does not prove that a transaction rolled back.

## Dependency refresh

The write port was first compared against the unmodified Go integration tree. A separate release-preparation change updates the Go toolchain to 1.27.5, refreshes the affected Go modules and frontend lockfile, and updates the development test environment. The Rust package uses the patched JSON parser, PostgreSQL-specific SQLx type features and the `time` library for expiry checks. The Go application handlers and database migrations remain unchanged. The release build must pass the same checks after this refresh. Dependency reports are specific to the scanner, platform, database date and artifact.

## Evidence to review

The [write comparison suite](../../backend-rust/tests/secret_write_parity.robot) tests independently generated IDs, per-server timestamps and ciphertext against each server's committed state. It verifies the exact ciphertext/nonce pair across each server's live row and revision, distinct nonces under a shared project key, independently recomputed audit hashes, job content, cross-decryption, concurrent updates and failure recovery. It uses isolated Go-migrated PostgreSQL databases and synthetic values. [Reproduction instructions](../../backend-rust/README.md#compare-authenticated-reads-and-writes-with-go) include the Go crypto fixture.

## Release decision

Route new writes back to Go by disabling the write proxy, draining Rust's writer and disabling its write switch. Verify the current and retained revisions and the chain before resuming writes. Never discard committed audit events or run destructive down-migrations for this rollback.

Human Security Engineer and Tech Lead review, integration CI, a staging rollback drill, and deployment-specific TLS, key custody and recovery acceptance remain open. The local checks do not qualify a live Vault Transit integration. See [ADR-0030](../adr/0030-incremental-rust-backend.md), the [threat model](../THREAT_MODEL.md#rust-secret-creation-and-updates-local-opt-in) and the [acceptance ledger](../validation/2026-10-02-harness-neutral-platform/ACCEPTANCE.md).
