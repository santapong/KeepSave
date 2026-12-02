# KeepSave public API in Rust

The widget can bootstrap its allowed origins from this Axum service. It reads the existing PostgreSQL schema that KeepSave's Go backend maintains. The HTTP listener and database connection are restricted to the local machine for this migration stage.

| Method and path | Behavior |
| --- | --- |
| GET /api/v1/embed-config/{project_id} | Returns the public project ID, enabled flag and allowed origins. Missing, disabled and deleted projects share a 404 body. Stored wildcard entries are removed. |
| GET /healthz | Reports the Rust process version and uptime. |
| GET /readyz | Checks live PostgreSQL connectivity. Database loss returns 503. |
| GET /api/docs | Serves the canonical KeepSave OpenAPI document byte for byte. The document describes the whole product. This binary implements the four routes in this table. |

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

## Verification on 3 December 2026

Rust 1.99.1 passed formatting, Clippy with warnings denied, its unit tests and a locked offline build. Nine Robot Framework 7.4.2 scenarios passed on PostgreSQL 16.15. The tests exercised the read role, a database stop/restart, the redirect contract, malformed identifiers, rate limits and clean process shutdown. A separate Vite proxy test exercised route selection, local Host and peer checks, credential handling and outages. The proxy also worked with the Vite 6.4.5 lockfile from the existing frontend working tree. Requests through a real Vite server, Rust process and disposable PostgreSQL instance returned the seeded public origins (200) and the disabled-project response (404).

The application source for this branch starts at 24da425. The older November frontend and Robot receipts belong to their respective Go-based working trees. This Rust milestone covers local HTTP and database behavior. Production routing, authentication, vault cryptography, writes, recovery and the optional agent platform remain on the migration plan.
