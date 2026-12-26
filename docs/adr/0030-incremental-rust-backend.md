# ADR-0030 — Migrate the KeepSave backend to Rust in stages

**Proposed, 3 December 2026.** Santapong selected Rust as the backend language. The proposed sequencing and production cutover are open for Tech Lead and Security review. Engineering record: keepsave#219.

The React application, widget and SDKs already consume the Go HTTP API. PostgreSQL holds encrypted revisions, versioned keys, current authority, audit and outbox records. Changing the implementation language requires compatibility with these consumers and with data created by older binaries.

1. Start with independent public reads. The opt-in local Rust process serves the widget allowlist, the existing OpenAPI bytes and process/database probes. Its database role needs column read privileges for the public projection. The existing Go service supplies protected operations. Review HTTP behavior against the Go handlers and exercise the role with synthetic PostgreSQL.
2. Inventory protected routes and define contract fixtures for accepted/denied operations and current session, role and key scope. Port read-side services alongside the existing parity tests. Keep one authority source.
3. Before moving vault writes, qualify Go-to-Rust and Rust-to-Go fixtures for ciphertext, wrapping, nonce, historical revisions, promotions, restore and audit-chain encoding. Check PostgreSQL locking, revocation races and atomic audit/outbox rollback. Security Engineer and Tech Lead own acceptance for these changes.
4. Migrate worker/jobs, recovery and CLI consumers with retained-state fixtures. Move optional MCP, broker, runner and profiles under their own gates. Record parity separately for each supported database and client.
5. Rehearse installation TLS, rate limiting behind the intended proxy, external restore, mixed-version upgrade and rollback. Route selected traffic only after exact-artifact checks and operator acceptance. Retire Go after the last consumer and rollback window are accounted for.

A single wholesale rewrite would postpone compatibility feedback until the entire vault and identity stack exists in Rust. Calling Go from Rust through FFI would couple the build and both runtimes in the same privileged process. Independent HTTP slices keep rollback at the route boundary and allow the existing callers to exercise both implementations. The trade-off is temporarily maintaining both runtimes and their tests.

The first milestone introduces a local loopback process. It has no write routes, signing material, master key or schema migration. A PostgreSQL connectivity probe can be healthy even when the embed role lacks its table grant. The representative widget journey must therefore be part of qualification. Rollback for this milestone is stopping the Rust process. The normal deployment still uses Go. Later write cutovers require an explicit compatible-reader plan before enabling new writers.

## Local session write design · 26 December 2026

KeepSave #223 ports the existing session revoke and logout contracts under ADR-0024 and ADR-0028. The existing read role stays read-only. An explicit writer connection performs a READ COMMITTED transaction with the same ordering as Go. Reading a session under a prior snapshot alone could miss a revocation while waiting for a lock. The transaction therefore checks the caller after acquiring the user and ordered session locks. PostgreSQL controls restrict the writer to the required changes without granting an update on user identities or a way to restore a revoked row.

Use the existing domain-derived audit key and persisted head. A separate append after committing the session would lose atomicity on an audit failure. A forwarding route to Go would leave Go responsible for the mutation. The Rust implementation owns the transaction, including the audit and outbox writes. Reverting the local feature switch leaves committed revocations and audit history intact. Security Engineer and Tech Lead own review before integration or production use.
