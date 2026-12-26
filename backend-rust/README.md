# KeepSave API in Rust

The local Axum process serves public routes plus opt-in authenticated reads and session revocation. Go owns login, token issuance and schema migrations. Both services use the same PostgreSQL state.

| Method and path | Behavior |
| --- | --- |
| GET /api/v1/embed-config/{project_id} | Returns the public project ID, enabled flag and allowed origins. Missing, disabled and deleted projects share a 404 body. Stored wildcard entries are removed. |
| GET /healthz | Reports the Rust process version and uptime. |
| GET /readyz | Checks live PostgreSQL connectivity. Database loss returns 503. |
| GET /api/docs | Serves the canonical KeepSave OpenAPI document byte for byte. The document describes the whole product. The local Rust routes are listed here. |

| Method and path with KEEPSAVE_RUST_AUTH_READS=1 | Authenticated behavior |
| --- | --- |
| GET /api/v1/projects | Go-issued human Bearer session. Lists active projects owned by the current user, newest first. An organization-assigned project also requires current membership. A member who does not own the project will not see it in this owner list. |
| GET /api/v1/account/sessions | Lists up to 100 sessions belonging to the caller, newest first, with the current session marked and active/expired/revoked status. |

## Authenticated reads on the local installation

The opt-in supports a Go installation configured with `JWT_ALG_VERIFY=RS256`. For a mixed HS256/RS256 cutover installation, keep authenticated traffic on Go. Authenticated routing is disabled by default. To enable it locally, start the Rust binary with `KEEPSAVE_RUST_AUTH_READS=1` and the dedicated PostgreSQL read role. Call the Rust listener directly with an existing human Bearer session. The Vite session switch below selects the account session routes independently of the public widget switch. Keep bearer values out of URLs, diagnostic logs and command history.

Rust verifies the RS256 signature with a signing or verifying public key. It then checks the Go session ID, user, hash of the exact token, expiry and revocation in the same PostgreSQL snapshot as the list query. A plain API key cannot substitute for a human session. These routes omit secret values and stored token hashes. The session list includes IP addresses and user agents, so its response is private and uses `Cache-Control: no-store`.

Set `KEEPSAVE_RUST_RESPONSE_TIMEZONE` to the PostgreSQL session timezone used by Go, for example `Asia/Bangkok` or `UTC` (the default). Go and Rust can represent the same instant with different offsets. This setting preserves timestamp strings for existing clients.

The public-only setup needs the four project columns described below. For authenticated reads, provision a dedicated non-owner login and the column grants exercised by the differential fixture, covering project metadata, organization membership, public verification keys and the session records needed to verify and list current authority. Agent status checking also reads lease, parent-key scope and revocation metadata to match Go's 401/403 distinction. The role needs neither write privileges nor access to password hashes, private signing keys, vault DEKs or stored secret values. [Read-role grants](sql/authenticated-read-grants.sql)

## Project detail and revision history

Set `KEEPSAVE_RUST_AUTH_READS=1` and `KEEPSAVE_RUST_PROJECT_METADATA=1` on the local Rust server. Both new routes are off by default. They require the PostgreSQL journal and the RS256 profile described above.

| Method and path | Access and response |
| --- | --- |
| GET /api/v1/projects/{id} | A human session with personal ownership or active organization membership at viewer level or above. Returns the same eight project fields as the list, under `project`. |
| GET /api/v1/projects/{id}/secrets/{secretId}/versions | A human with project access or a scoped API key. Returns up to 100 entries, newest first. Each contains `revision`, `operation`, `created_at` and `actor_id` when present. |

A nonempty X-API-Key takes precedence over a Bearer token on history, including when the key is invalid. The key needs read scope for the project, environment and actual secret name. A mismatched name or stored environment gets the same 404 as a missing live secret. An authorized human can see a deletion revision. Both routes recheck access after acquiring the same ordered PostgreSQL locks as Go. See the [handlers](src/project_metadata.rs) and [key checks](src/project_metadata/key.rs).

Have a trusted database owner apply the [authenticated read grants](sql/authenticated-read-grants.sql) and then install the [metadata grants and functions](sql/project-metadata-grants.sql) once on the same local database. Use a dedicated non-owner login with CONNECT. For example, from this directory with psql configured for the disposable database and an existing login named `metadata_reader`, run

```sh
psql -X -v ON_ERROR_STOP=1 -v reader=metadata_reader -f sql/authenticated-read-grants.sql
psql -X -v ON_ERROR_STOP=1 -v reader=metadata_reader -f sql/project-metadata-grants.sql
```

The database functions resolve a presented key digest and take row locks without granting UPDATE. The reader can see secret names for scope checks. It has no grants for encrypted values, nonces, stored API-key hashes or vault keys. Startup refuses a missing function or incorrect effective privileges. A live grant mismatch makes `/readyz` return 503. Keep the reader separate from the optional session writer. [Privilege checks](sql/check-project-metadata.sql)

For the local React app, keep the relative API base and start Vite from the frontend directory with

```sh
KEEPSAVE_RUST_PROJECT_PROXY=1 KEEPSAVE_RUST_PUBLIC_PORT=18080 \
KEEPSAVE_API_PROXY=http://127.0.0.1:8080 npm run dev -- --host 127.0.0.1
```

This switch forwards only body-free GETs with canonical UUID paths and the selected credential to a trusted loopback listener. History can include the first `environment` query value from `alpha`, `uat` or `prod`. Other query fields are dropped. A failed Rust request is never replayed against Go. Sign in with a synthetic account, open a project, then choose **History** next to an Alpha secret. The project list, live secret list, individual values and restore actions still use Go. To roll back, unset `KEEPSAVE_RUST_PROJECT_PROXY` and restart Vite, then drain Rust and disable `KEEPSAVE_RUST_PROJECT_METADATA`. No journal conversion is needed.

## Session revocation and logout

Both writes are disabled by default. They use the same tracked human session and RS256 policy as the read API.

| Method and path | Effect |
| --- | --- |
| DELETE /api/v1/account/sessions/{sessionId} | Revoke one login owned by the caller. A different active session can repeat the request with no additional events. |
| POST /api/v1/auth/logout | Revoke the current human session. A subsequent request with that credential receives 401. |

A successful transaction returns 204 after the session, chained audit entry, head revision and local identity job commit. A foreign or missing ID returns the same 404. A signed active agent receives 403. A missing or invalid Bearer receives 401. An API key alone cannot authorize either route. An unavailable database or required event failure prevents a successful response. After a network interruption, check current state before retrying. [Transaction](src/session_writer.rs) · [Audit verification](src/audit_chain.rs)

### Enable in a trusted local installation

1. Use a Go-seeded PostgreSQL database with a nonempty, verified audit chain, synchronized signing keys and the authenticated reader described above. Create a separate non-owner login with CONNECT, no inherited writer or administrator permissions, and no membership in the reader role. Give each role an explicit database name on the same local endpoint.
2. Have the trusted database owner install [the writer grants](sql/session-revocation-grants.sql) once, using psql with `-v ON_ERROR_STOP=1 -v writer=your_writer_role`. The script creates an isolated schema with two narrow helper functions and three constrained views. It refuses an existing schema. It leaves the Go tables and their formats intact. [Effective privilege checks](sql/check-session-writer.sql)
3. Provision the existing binary 32-byte audit-chain subkey through the installation's private key management process. It must match `DeriveAuditChainKey()` in [Go](../backend/internal/crypto/crypto.go). Use a regular file owned by the service user, mode 0400 or 0600 in a private directory on Unix. A master key, hex string, base64 string or trailing newline will fail validation. The test fixture derives its own key from a disposable synthetic master.
4. Set the backend variables below through private runtime configuration. Keep real URLs, tokens and the key outside source control and frontend variables.

| Variable | Setting |
| --- | --- |
| `KEEPSAVE_RUST_AUTH_READS` | `1` |
| `KEEPSAVE_RUST_SESSION_REVOCATION` | `1` |
| `KEEPSAVE_RUST_DATABASE_URL` | Local authenticated reader connection |
| `KEEPSAVE_RUST_WRITER_DATABASE_URL` | Dedicated local session writer connection |
| `KEEPSAVE_RUST_AUDIT_KEY_FILE` | Path to the private derived key file |

At startup Rust checks writer permissions and verifies the complete chained epoch under the persisted head lock. Rows predating the chain have two NULL hash fields. Startup refuses an empty, unverifiable or inconsistent chain. Verification streams the canonical audit fields and retains the link map in memory. Plan startup time and memory for the installation's audit history. The writer uses up to two additional database connections. Readiness checks the database and writer grants. Liveness remains independent of database availability.

For the development app, start Vite from the frontend directory with the session switch enabled and the relative same-origin API base. The Vite port and the local Rust listener must be controlled by the same trusted operator.

```sh
KEEPSAVE_RUST_SESSION_PROXY=1 KEEPSAVE_RUST_PUBLIC_PORT=18080 \
KEEPSAVE_API_PROXY=http://127.0.0.1:8080 npm run dev -- --host 127.0.0.1
```

The selected session list GET, canonical UUID DELETE and logout POST carry only the Authorization header from the client. Login and other operations continue to Go. A Rust outage produces a failed session request without a write replay or fallback to Go. To exercise this locally, sign in to a synthetic account in two browser contexts. Revoke the other login from **Account settings → Your sessions**. Verify that the selected login loses access on its next request and the caller can still refresh. Use the sidebar sign-out to revoke the caller.

To roll back, route new session traffic to the compatible Go API by unsetting the session proxy switch and restarting Vite, then drain Rust and restart it with revocation disabled. Keep the committed database history and revoked flags intact. A revoked client must sign in again. Production routing and key custody require installation review.

## Run the public profile locally

Use a configured **local** database with KeepSave's PostgreSQL migrations applied. Supply a dedicated login with CONNECT on the database, USAGE on the public schema and SELECT on just four columns of public.projects (id, allowed_origins, embed_policy_enabled and deleted_at). A writable database login is unnecessary. The service opens up to four connections, with read-only transactions and query timeouts. Migration and account management remain operator actions.

Build with Cargo from this directory. The example database URL uses a local Unix socket. Substitute your installation's read role, database and socket directory. Keep credential-bearing connection strings in your installation's private configuration.

```sh
cargo build --locked
KEEPSAVE_RUST_DATABASE_URL='postgresql://embed_reader@localhost/keepsave?host=/var/run/postgresql&sslmode=disable' \
KEEPSAVE_RUST_LISTEN='127.0.0.1:18080' \
CORS_ORIGINS='https://widget.example' \
cargo run --locked
```

From a second terminal, request the public projection of an existing enabled test project.

```sh
curl --fail http://127.0.0.1:18080/readyz
curl --fail "http://127.0.0.1:18080/api/v1/embed-config/$PROJECT_ID"
```

The widget uses this GET before its credential handshake. For local development, start the Rust listener and the normal Go API, then run this command from the frontend directory:

```sh
KEEPSAVE_RUST_PUBLIC_PROXY=1 KEEPSAVE_RUST_PUBLIC_PORT=18080 \
KEEPSAVE_API_PROXY=http://127.0.0.1:8080 npm run dev -- --host 127.0.0.1
```

On localhost, the Vite development server sends the widget bootstrap and API document GETs to Rust. It constructs requests with just the path. Private routes continue to Go. If Rust stops, these public requests receive 502. To restore the default all-Go development routing, restart Vite with the opt-in variable unset. The Vite proxy shares one socket-peer rate limit across callers. Cross-origin embedding requires separate integration with the selected ingress and CORS configuration.


The direct socket peer owns the request budget. The general limit is 100 requests per second with burst 200. The widget adds a limit of 10 per minute with burst 10, including malformed identifiers. Configure exact comma-separated CORS origins for cross-origin browser reads. This local milestone omits the Go deployment's trusted-proxy and wildcard-origin modes. Local PostgreSQL TCP connections require a numeric loopback address. Use a private Unix socket when available. Remote database TLS and external ingress belong to a later deployment milestone.

## Check changes

The [Robot suite](tests/acceptance.robot) starts a disposable PostgreSQL instance on a private Unix socket, seeds synthetic rows and starts a fresh Rust process for each scenario. Its database role has read access to the public projection. It also exercises outage and recovery. The suite needs a non-root user, PostgreSQL 16 server/client tools and Robot Framework. For example, from this directory on Ubuntu with PostgreSQL 16 installed:

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked
PG_BIN=/usr/lib/postgresql/16/bin \
KEEPSAVE_RUST_TEST_BINARY="$(cargo metadata --no-deps --format-version 1 | python3 -c 'import sys,json; print(json.load(sys.stdin)["target_directory"])')/debug/keepsave-public-api" \
python3 -m robot --outputdir /tmp/keepsave-robot-report tests/acceptance.robot
```

On a noexec checkout, export CARGO_TARGET_DIR pointing to a writable directory on an executable filesystem before building. PG_SHARE can point to the PostgreSQL share directory for a relocated installation. See [the migration decision and remaining stages](../docs/adr/0030-incremental-rust-backend.md).

## Compare authenticated reads and writes with Go

Build the reference server from the same checkout. Supply PG_BIN, KEEPSAVE_RUST_TEST_BINARY and your Robot Python as in the public suite. Set KEEPSAVE_GO_TEST_BINARY to the **absolute** path of the built Go server. On Linux, the differential suite runs as a non-root user inside a network namespace containing only loopback, since the reference Go server binds all interfaces. For example, from the repository root with an executable build directory:

```sh
(cd backend && CGO_ENABLED=0 go build -mod=readonly -trimpath -o "$KEEPSAVE_GO_TEST_BINARY" ./cmd/server)
unshare --user --map-current-user --net --keep-caps sh -ec \
  'ip link set lo up; exec python3 -m robot --outputdir "$1" backend-rust/tests/auth_parity.robot backend-rust/tests/revocation_parity.robot backend-rust/tests/metadata_parity.robot' \
  parity "$REPORT_DIR"
```

Set REPORT_DIR to a fresh local report directory. The suite creates a private PostgreSQL cluster, starts Go to run its actual migrations, issues synthetic accounts and credentials via the Go API, and starts Rust with a separate read-only role. Each comparison sends the same request to each binary and checks HTTP status, complete parsed JSON and the scenario's expected result. Reports log the route and statuses. [Scenarios](tests/auth_parity.robot)

The [revocation suite](tests/revocation_parity.robot) clones the seeded database before either implementation changes it. It compares identical authenticated requests, session status, exact HMAC head and revision, audit contents and outbox events. Each implementation generates its own row IDs and timestamps. Controlled failures check rollback and recovery. A lock-order test reproduces a revoke waiting behind a successful logout. Go restarts against the Rust database to verify the final chain. Run with `KEEPSAVE_PARITY_TIMEZONE=Asia/Bangkok` and again with `KEEPSAVE_PARITY_TIMEZONE=UTC`, each using a fresh report directory. The fixture supplies both private URLs and a generated audit key.

The [metadata suite](tests/metadata_parity.robot) uses the same Go-migrated database for both servers. It compares HTTP status and complete parsed JSON against Go and checks the expected outcomes independently. It covers every organization role, credential precedence, scoped keys, deleted history, a 101-revision Go journal, a separate synthetic tombstone with no actor, missing and excessive privileges, outage and recovery. For concurrent checks it observes both requests blocked on the same subject in PostgreSQL before changing authority. The revocation suite also enables both features together on cloned state, revokes a login, and tests both readers with the revoked login and a surviving sibling.

## Public milestone on 3 December 2026

Rust 1.99.1 passed formatting, Clippy with warnings denied, its unit tests and a locked offline build. Nine Robot Framework 7.4.2 scenarios passed on PostgreSQL 16.15. The tests exercised the read role, a database stop/restart, the redirect contract, malformed identifiers, rate limits and clean process shutdown. A separate Vite proxy test exercised route selection, local Host and peer checks, credential handling and outages. The proxy also worked with the Vite 6.4.5 lockfile from the existing frontend working tree. Requests through a real Vite server, Rust process and disposable PostgreSQL instance returned the seeded public origins (200) and the disabled-project response (404).

The application source for this branch starts at 24da425. The older November frontend and Robot receipts belong to their respective Go-based working trees. This Rust milestone covers local HTTP and database behavior. Production routing, authentication, vault cryptography, writes, recovery and the optional agent platform remain on the migration plan.

## Authenticated-read verification, 3 December 2026

The authenticated suite ran ten scenarios against an unmodified Go server built from this repository and the Rust candidate, on PostgreSQL 16.15. In each of Asia/Bangkok and UTC, 43 paired requests matched on HTTP status and parsed JSON: 15 successes, 24 unauthorized, two forbidden and two service-unavailable responses. Nine public-route regressions also passed. The tests use Go-issued human sessions, a scoped API key and a Go-issued leased agent credential. They exercise stored-session expiry and hash mismatches, logout, loss of membership, live and revoked agent leases, and database outage/recovery.

The supported comparison uses synchronized RS256 verification keys. Rust reads key status from PostgreSQL on each request. Go keeps its loaded keys in memory, so rotation across running instances and restart behavior require a separate comparison before an external cutover. A database outage can also change the precise refusal status for an invalid signature because Rust needs the public key lookup before checking it. Both services deny access. Plaintext vault reads and all writes outside session revocation retain their existing Go paths.

## Revocation verification, 26 December 2026

On the migration branch, the local Robot Framework 7.4.2 run on PostgreSQL 16.16 passed nine public scenarios, eleven authenticated-read scenarios and twelve revocation scenarios. The two authenticated suites passed again in UTC. Each timezone included 26 sequential write comparisons with full response and state checks, two further unavailable-database comparisons, concurrent requests and a verified Go restart. Database-generated row IDs and timestamps differ by design. The comparisons require the same session flags, HMAC links, head revision, audit metadata and outbox payloads.

The local Vite/browser check signed in through Go, stopped that disposable Go process, revoked another session through Rust, refreshed the list and signed out. Both mutations returned 204. The database recorded two new audit events and two corresponding jobs. Go accepted the chain at restart and rejected the old login. New sign-in and provider discovery still require the Go API. External release acceptance, large production histories and coordinated key rotation remain open.

## Project and revision verification, 26 December 2026

KeepSave #224 passed all 52 Robot Framework 7.4.2 scenarios separately in Asia/Bangkok and UTC on PostgreSQL 16.16. Each run included nine public tests, eleven authenticated list tests, thirteen session tests and nineteen metadata tests. Across the metadata and combined session scenarios, each timezone included 42 project-detail and 85 history comparisons against the unmodified Go server. HTTP status and parsed JSON matched on all 127 pairs. Six pairs per run waited for a database lock while membership, session or API-key access changed.

A visible browser using Vite and synthetic accounts exercised sign-in, project selection and the history panel. Loopback observers verified that Go handled login and secret listing, while Rust served project detail and revision summaries. The panel showed the update and creation in descending order without the test value. The check left restore untouched. These results cover the local PostgreSQL profile. Production routing, key rotation across running instances, and alternate database engines require separate acceptance.
