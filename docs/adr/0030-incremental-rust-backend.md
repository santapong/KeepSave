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

## Local project and revision reads · 26 December 2026

KeepSave #224 moves project detail and the PostgreSQL revision list behind a separate switch. Project detail requires a tracked human. History also accepts a project API key with current read, environment and secret-name authority. Only the history route accepts the key in preference to a Bearer header. The response is a list of at most 100 revision summaries. Existing version values, restores and mutations stay with Go.

Use the existing reader and two owner-installed database functions. One resolves only a presented API key digest. The other acquires the ordered subject, organization, project, membership and credential locks required by the shared authority contract. PostgreSQL requires write-capable transactions for row locks. Use READ COMMITTED for that transaction and give the reader no table write grants. Recheck the credential after the wait and hold locks through the final projection. Reusing the earlier authentication snapshot could miss committed revocations. Go remains available for rollback by disabling the local proxy. Production use remains subject to Security Engineer and Tech Lead review.

## Current secret reads · 26 December 2026

KeepSave #225 applies the existing key hierarchy and transactional read contract of ADR-0018, ADR-0019 and ADR-0024. First qualify the two-way envelope format with the actual Go crypto package and the Rust AEAD library on disposable keys. Include rotation, failed authentication and audit-key derivation. Stop on incompatibility. This change introduces no encryption scheme, data conversion or new credential format.

The two current-value GETs append audit and outbox records. Use one PostgreSQL transaction and a dedicated, opt-in login. Keep the metadata role unable to select values. A separate post-response audit write could lose the trail and a remote decryption call would split authority across transactions. Check the current committed authority before selecting the exact revision, then commit before delivering any plaintext. Compare the complete JSON response and durable effects on independent copies of a Go-seeded vault. Keep historical value reads, restore and vault mutations on Go.

Rollback routes future requests back to Go and preserves committed read events. No production approval is implied. The holder of the master key needs explicit operator trust, installation-level secret custody, and Security Engineer and Tech Lead review before integration.

## Batch and historical values · 26 December 2026

KeepSave #226 reuses the accepted vault, key-version and audit contracts in ADR-0018, ADR-0019 and ADR-0024. A batch must read unique requested names in order, check permissions for each and commit every read event together. A loop of independent HTTP reads could leave partially committed receipts. The implementation uses one locked PostgreSQL transaction. It reports absent and hidden names alike and applies the byte limit to the entire batch before commit.

Historical retrieval checks current project and live secret access first. It requests exactly one project, secret and positive revision from an owner-installed database function. A grant on the raw revision and key tables would expose every retained envelope. Keep the historical grant and route separate from current reads. No new key hierarchy, payload rewrite, restore or vault mutation is involved.

Confirm both behaviors against Go on identical disposable databases and check Go restart after mixed reads. Rollback routes future requests to Go, drains the affected Rust profile and removes its historical execution right before returning to a current-only configuration. Leave the journal and committed read events intact. Operator integration and production exposure still need Security Engineer and Tech Lead review.

## Secret creation and updates · 26 December 2026

KeepSave #227 applies the existing AES-256-GCM, key rotation, journal and audit decisions to POST and PUT. Keep the wire format and Go schema unchanged. Reuse the authorized value profile's key custody and transaction barriers, and isolate mutation privileges in a separate login. The writer selects the current wrapped project key and seals the submitted value in Rust. A restricted owner-installed function binds the project, environment, immutable identity, data key and expected revision and stores the encrypted bytes. Direct UPDATE grants on the journal or a second post-commit audit transaction would defeat the existing guarantees.

The service preserves the optional expected revision for older clients. The dashboard submits the observed revision when available and surfaces a conflict without replaying an update. A returned error after connection loss requires checking the current state before the next write. Test independently generated ciphertext by cross-reading and checking authentication, event contents, chain continuity and previous versions. Rolling back the switch leaves the committed PostgreSQL data readable by Go. Delete, restore, key rotation and promotion stay on Go. A feature branch and local candidate are for review only.
