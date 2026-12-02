# KeepSave read API in Rust

The widget can bootstrap its allowed origins from this Axum service. It reads the existing PostgreSQL schema that KeepSave's Go backend maintains. The HTTP listener and database connection are restricted to the local machine for this migration stage.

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

The opt-in supports a Go installation configured with `JWT_ALG_VERIFY=RS256`. For a mixed HS256/RS256 cutover installation, keep authenticated traffic on Go. Authenticated routing is disabled by default. To enable it locally, start the Rust binary with `KEEPSAVE_RUST_AUTH_READS=1` and the dedicated PostgreSQL read role. Call the Rust listener directly with an existing human Bearer session. The Vite public proxy still routes private requests to Go. Keep bearer values out of URLs, diagnostic logs and command history.

Rust verifies the RS256 signature with a signing or verifying public key. It then checks the Go session ID, user, hash of the exact token, expiry and revocation in the same PostgreSQL snapshot as the list query. A plain API key cannot substitute for a human session. These routes omit secret values and stored token hashes. The session list includes IP addresses and user agents, so its response is private and uses `Cache-Control: no-store`.

Set `KEEPSAVE_RUST_RESPONSE_TIMEZONE` to the PostgreSQL session timezone used by Go, for example `Asia/Bangkok` or `UTC` (the default). Go and Rust can represent the same instant with different offsets. This setting preserves timestamp strings for existing clients.

The public-only setup needs the four project columns described below. For authenticated reads, provision a dedicated non-owner login and the column grants exercised by the differential fixture, covering project metadata, organization membership, public verification keys and the session records needed to verify and list current authority. Agent status checking also reads lease, parent-key scope and revocation metadata to match Go's 401/403 distinction. The role needs neither write privileges nor access to password hashes, private signing keys, vault DEKs or stored secret values. [Read-role grants](sql/authenticated-read-grants.sql)

## Run locally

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

## Compare authenticated reads with Go

Build the reference server from the same checkout. Supply PG_BIN, KEEPSAVE_RUST_TEST_BINARY and your Robot Python as in the public suite. Set KEEPSAVE_GO_TEST_BINARY to the **absolute** path of the built Go server. On Linux, the differential suite runs as a non-root user inside a network namespace containing only loopback, since the reference Go server binds all interfaces. For example, from the repository root with an executable build directory:

```sh
(cd backend && CGO_ENABLED=0 go build -mod=readonly -trimpath -o "$KEEPSAVE_GO_TEST_BINARY" ./cmd/server)
unshare --user --map-current-user --net --keep-caps sh -ec \
  'ip link set lo up; exec python3 -m robot --outputdir "$1" backend-rust/tests/auth_parity.robot' \
  parity "$REPORT_DIR"
```

Set REPORT_DIR to a fresh local report directory. The suite creates a private PostgreSQL cluster, starts Go to run its actual migrations, issues synthetic accounts and credentials via the Go API, and starts Rust with a separate read-only role. Each comparison sends the same request to each binary and checks HTTP status, complete parsed JSON and the scenario's expected result. Reports log the route and statuses. [Scenarios](tests/auth_parity.robot)

## Public milestone on 3 December 2026

Rust 1.99.1 passed formatting, Clippy with warnings denied, its unit tests and a locked offline build. Nine Robot Framework 7.4.2 scenarios passed on PostgreSQL 16.15. The tests exercised the read role, a database stop/restart, the redirect contract, malformed identifiers, rate limits and clean process shutdown. A separate Vite proxy test exercised route selection, local Host and peer checks, credential handling and outages. The proxy also worked with the Vite 6.4.5 lockfile from the existing frontend working tree. Requests through a real Vite server, Rust process and disposable PostgreSQL instance returned the seeded public origins (200) and the disabled-project response (404).

The application source for this branch starts at 24da425. The older November frontend and Robot receipts belong to their respective Go-based working trees. This Rust milestone covers local HTTP and database behavior. Production routing, authentication, vault cryptography, writes, recovery and the optional agent platform remain on the migration plan.

## Authenticated-read verification, 3 December 2026

The authenticated suite ran ten scenarios against an unmodified Go server built from this repository and the Rust candidate, on PostgreSQL 16.15. In each of Asia/Bangkok and UTC, 43 paired requests matched on HTTP status and parsed JSON: 15 successes, 24 unauthorized, two forbidden and two service-unavailable responses. Nine public-route regressions also passed. The tests use Go-issued human sessions, a scoped API key and a Go-issued leased agent credential. They exercise stored-session expiry and hash mismatches, logout, loss of membership, live and revoked agent leases, and database outage/recovery.

The supported comparison uses synchronized RS256 verification keys. Rust reads key status from PostgreSQL on each request. Go keeps its loaded keys in memory, so rotation across running instances and restart behavior require a separate comparison before an external cutover. A database outage can also change the precise refusal status for an invalid signature: Rust needs the public key lookup before checking it. Both services deny access. Plaintext vault reads, project detail and writes retain their existing Go paths.
