# KeepSave API in Rust

The local Axum process serves public routes plus opt-in authenticated reads, session revocation, secret creation and secret updates. Go owns login, token issuance and schema migrations. Both services use the same PostgreSQL state.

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

## Building the session verifier

Use the checked-in Cargo.lock and the tested Linux toolchain from the Rust workflow. The patched `jsonwebtoken` 10.4 line uses its local `aws_lc_rs` provider with PEM loading disabled. Keep a C compiler, CMake, make and Perl available on the build host. The verifier consumes the same DER public keys issued by Go. No AWS service, credentials or remote key lookup is involved. Vault encryption still uses `ring`. Run `bash scripts/check-rust-dependencies.sh` from the repository root with Trivy 0.74.0 and Python 3.11 or later before building a candidate. The new native dependency may raise the required glibc version on recent build hosts. For the Linux review archive, build with compatible target headers and check both ELF symbol versions and loader dependencies before claiming the existing glibc 2.34 baseline.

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

A nonempty X-API-Key takes precedence over a Bearer token on history, including when the key is invalid. The key needs read scope for the project, environment and actual secret name. A mismatched name or stored environment gets the same 404 as a missing live secret. An authorized human can see a deletion revision. Both routes recheck access after acquiring the same ordered PostgreSQL locks as Go. See the [handlers](src/project_metadata.rs) and [key checks](src/project_access/key.rs).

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

This switch forwards only body-free GETs with canonical UUID paths and the selected credential to a trusted loopback listener. History can include the first `environment` query value from `alpha`, `uat` or `prod`. Other query fields are dropped. A failed Rust request is never replayed against Go. Sign in with a synthetic account, open a project, then choose **History** next to an Alpha secret. With only this proxy switch set, the project list, current secret values and restore actions still use Go. To roll back, unset `KEEPSAVE_RUST_PROJECT_PROXY` and restart Vite, then drain Rust and disable `KEEPSAVE_RUST_PROJECT_METADATA`. No journal conversion is needed.

## Current secret values

This local PostgreSQL profile is **off by default**. It gives the Rust process access to the existing vault master key. Qualify [encryption compatibility](#check-encryption-compatibility-before-value-reads) with the exact build and a disposable Go-seeded database first. Keep traffic on Go for unsupported installations.

| Method and path | Result |
| --- | --- |
| GET /api/v1/projects/{id}/secrets?environment=alpha | The authorized current entries in database key order, under `secrets`. A missing environment is a 400. No matching keys gives an empty array. |
| GET /api/v1/projects/{id}/secrets/{secretId} | The current entry under `secret`. A deleted, missing or hidden entry gives a 404. |

These routes require a personal owner or an active organization editor, promoter or admin. A nonempty X-API-Key takes priority over a Bearer token. Human sessions, scoped API keys and active leased agent tokens must pass the Go admission checks. The [value authorization code](src/secrets/authority.rs) rechecks current authority under project locks. It checks the deadline again for each row. A key must match the actual secret name and environment. A lease also needs its recorded issuance, current parent and valid scope.

For each admitted value, Rust appends a chained `secret.read` audit record and a local `vault.event` job, then opens the current revision using its own wrapped key. A failed event, decryption or raw list size check rolls back the complete transaction. Only committed reads reach the client. Responses use `Cache-Control: no-store`. A retry can create another read event.

The list accepts `resolve=true`. Go's 4 MiB raw collection limit counts each encoded internal record before resolution. References resolve after commit against authorized entries in the same environment. A missing reference returns 403 and preserves the original read events. Cycles retain literal tokens and recursion stops at depth 16. **Compatibility limit** — Rust also caps cumulative expansion work at 64 MiB and 1,048,576 substitutions per request. Exceeding either returns 400 after the raw read commits. The Go resolver lacks these two limits.

### Enable on a private development host

1. Apply the reader and metadata grants above. Have a trusted schema owner provision a different non-owner login with CONNECT to the same local database. Install [secret read grants](sql/secret-read-grants.sql) once. For example, with the database already selected in psql, use `psql -X -v ON_ERROR_STOP=1 -v vault=vault_reader -f sql/secret-read-grants.sql`. The role can select current encrypted envelopes through a view, append restricted events and advance the audit head. It cannot select historical ciphertext or raw vault key tables. Keep it separate from the optional session writer.
2. Provision the existing 32 **binary** master-key bytes as an owner-only regular file, mode 0400 or 0600, owned by the Rust process user. The file must be local and cannot be a symlink. Never pass key bytes, secret values or tokens on the command line or through Vite. Use synthetic accounts and disposable keys for development.
3. Supply the following settings privately to the Rust server. The value profile derives its audit subkey internally. Session revocation still has its own configuration when enabled.

| Variable | Required value |
| --- | --- |
| `KEEPSAVE_RUST_AUTH_READS` | `1` |
| `KEEPSAVE_RUST_PROJECT_METADATA` | `1` |
| `KEEPSAVE_RUST_SECRET_READS` | `1` |
| `KEEPSAVE_RUST_DATABASE_URL` | Existing metadata reader connection |
| `KEEPSAVE_RUST_SECRET_DATABASE_URL` | Dedicated local vault connection |
| `KEEPSAVE_RUST_MASTER_KEY_FILE` | Private key file path |
| `KEEPSAVE_RUST_RESPONSE_TIMEZONE` | Match Go's database time zone |

Startup checks the [effective grants](sql/check-secret-reads.sql) and verifies the existing nonempty audit chain under its head lock. Grant drift makes `/readyz` unavailable. Up to two additional database connections are used. Restart the service after changing key material. Operators must manage the database objects, role memberships and file custody.

To try the app with a trusted loopback server, keep the relative API base and start Vite from the frontend directory with

```sh
KEEPSAVE_RUST_SECRET_PROXY=1 KEEPSAVE_RUST_PUBLIC_PORT=18080 \
KEEPSAVE_API_PROXY=http://127.0.0.1:8080 npm run dev -- --host 127.0.0.1
```

The independent Vite switch selects only the two canonical body-free GETs. It forwards the selected credential, a supported environment and the list resolution option. It refuses redirects and never retries an audited read against Go. Enable `KEEPSAVE_RUST_PROJECT_PROXY=1` separately for detail and history metadata. The independent batch and historical routes are described below. Go retains login, restore, delete, rotation, recovery and promotion. Creation and updates have a separate switch below.

To roll back, unset `KEEPSAVE_RUST_SECRET_PROXY` and restart Vite against Go. Drain Rust and restart it without `KEEPSAVE_RUST_SECRET_READS`, its master-key file setting and its dedicated vault connection. Verify Go startup against the committed audit chain and read a known synthetic entry. No data rewrite is required. Existing audit events and jobs must remain intact.

## Batch and historical secret values

These are independent extensions to the [current-value profile](#current-secret-values). Both are disabled by default. Each requires `KEEPSAVE_RUST_SECRET_READS=1` and its prerequisites. Go continues to own restore, deletion and rotation. The write profile below controls creation and updates.

| Route | Rust server switch | Vite development switch |
| --- | --- | --- |
| `POST /api/v1/projects/{id}/secrets/batch` | `KEEPSAVE_RUST_BATCH_READS=1` | `KEEPSAVE_RUST_BATCH_PROXY=1` |
| `GET /api/v1/projects/{id}/secrets/{secretId}/versions/{version}` | `KEEPSAVE_RUST_HISTORICAL_READS=1` | `KEEPSAVE_RUST_HISTORICAL_PROXY=1` |

### Batch behavior

The [batch handler](src/secrets/batch.rs) accepts a JSON object with an environment and 1–100 names, counted before deduplication. Use UTF-8 JSON with unique field names, up to 1 MiB. A name must be 1–255 bytes and contain no whitespace, control characters or equals sign. For example, a client might request

```json
{"environment":"alpha","keys":["DB_HOST","DB_PORT","DB_HOST"]}
```

The response contains `secrets` and `missing_keys`. Each list keeps first-occurrence order. Deleted, absent and out-of-scope names share the missing list. This operation returns raw current values without expanding references. A valid lease permits batch access within its signed scope and current parent grant. API-key names use the current grant after lock acquisition. Access and credential deadlines are checked before reading each row.

One transaction records each admitted unique value once. The 4 MiB limit includes Go's internal record fields and the complete encoded envelope with missing names. Size, decryption or event failure rolls back the batch. Keep keys and returned values out of request and error logs.

### Historical behavior and database access

Historical reads require an authorized human session or a project API key whose current read scope includes the live entry. Leased agents cannot retrieve previous values. Request a positive revision number. A successful response is the bare vault record with the requested revision and value, the live entry's timestamps and environment, and `deleted: false`. The historical key is selected by the revision's key ID, including after rotation. The read event and local job also identify that revision. A deleted secret or a nonexistent revision cannot return a value.

Batch reads require no new database grants. For historical reads, have the trusted schema owner install the [revision function](sql/historical-read-grants.sql) once after the current-value grants, using the dedicated vault login. For example, from this directory against the selected disposable database, run

```sh
psql -X -v ON_ERROR_STOP=1 -v vault=vault_reader -f sql/historical-read-grants.sql
```

The function selects one revision for an active project and a live secret. Its caller can request retained encrypted envelopes, so the vault login and master key together are highly privileged. The metadata reader must lack EXECUTE. Startup checks the historical privilege against the selected profile. A mismatch at runtime makes `/readyz` unavailable. Drain instances that share the login before changing the grant.

### Local client and rollback

The [frontend client](../frontend/src/api/client.ts) exports `readSecretBatch` and `readSecretVersion`. Both require an explicit call. Opening the history panel continues to request only metadata. Use a trusted loopback port and the relative app API base. To exercise both routes through Vite, start it from the frontend directory with

```sh
KEEPSAVE_RUST_BATCH_PROXY=1 KEEPSAVE_RUST_HISTORICAL_PROXY=1 \
KEEPSAVE_RUST_PUBLIC_PORT=18080 KEEPSAVE_API_PROXY=http://127.0.0.1:8080 \
npm run dev -- --host 127.0.0.1
```

The proxy requires canonical UUIDs, positive decimal versions and same-origin local requests. Batch forwarding requires a single Content-Length of 1–1,048,576 bytes and unencoded `application/json`, optionally with a UTF-8 charset. The proxy rejects chunked bodies, redirects and noncanonical routes. It never retries a failed read against Go. The selected backend may already have committed a read even if the response was lost.

To roll back, unset the corresponding proxy switches and restart Vite against Go. Drain Rust before disabling its historical switch. A current-only or batch-only vault login must also lose the historical execution right. For the example login, the schema owner can toggle that specific grant without dropping data or changing keys.

```sql
REVOKE EXECUTE ON FUNCTION keepsave_secret.read_revision(uuid,uuid,bigint) FROM vault_reader;
```

To re-enable history, use `GRANT EXECUTE` on the same function to the dedicated login and enable the matching server flag before bringing it back online. Verify readiness and Go's audit-chain check. Keep the original read receipts.

## Secret creation and updates

The internal-vault candidate adds two opt-in writes. The [handlers](src/secrets/writes.rs) use the same local wrapped keys, encryption format, revision journal and audit head as Go. The [candidate notes](../docs/releases/rust-secret-writes-0.1.0.md) describe the review boundary.

| Operation | Contract |
| --- | --- |
| `POST /api/v1/projects/{id}/secrets` | Supply a key, a nonempty value and `alpha`, `uat` or `prod`. Success returns 201 and revision 1. |
| `PUT /api/v1/projects/{id}/secrets/{secretId}` | Supply the new value and preferably the positive integer `expected_revision`. Success returns 200 with the next revision. |

Both responses contain the committed `secret` projection, including the submitted value, and use `Cache-Control: no-store`. Keep values out of URLs, shell history, screenshots and logs. Use valid UTF-8 JSON up to 1 MiB. New names have a 255-byte limit and cannot contain whitespace, control characters or `=`. Updating an existing enrolled name does not rename it or apply a new byte limit retroactively.

Use a tracked human session or a write-scoped API key. A nonempty X-API-Key takes precedence over Bearer. The owner of a personal project or an organization editor, promoter or administrator must still have authority when project locks are acquired. A write-only key can submit a permitted value without gaining read access. An agent token cannot write.

### Enable the writer

The workload safety revision also requires Go migration 034. The startup and readiness checks require the valid per-key nonce index and an enabled insert counter on the public journal. No writer grant to the usage or health table is needed. [Read the migration preflight](../docs/design/2026-12-27-workload-safety/README.md#upgrade-and-rollback) first. The additional [workload suite](tests/workload_safety.robot) uses the Python SDK from this checkout, a Go issuer and the Rust data APIs against a single private PostgreSQL database. API key preview, owner inspection and workload reporting are Go control operations.

1. Complete the [current-value setup](#current-secret-values). Only the local raw-key test profile is qualified here. Real custody through a production provider is a separate acceptance step.
2. On a disposable database with the Go migrations already applied, have the schema owner create a separate non-owner login with CONNECT. Never reuse the reader, value-reader or session-writer login. Ensure only trusted owners can create objects in the public schema. Apply the [mutation grants](sql/secret-write-grants.sql) once. For example, with the intended database selected in psql, run `psql -X -v ON_ERROR_STOP=1 -v writer=secret_mutator -f sql/secret-write-grants.sql` from this directory.
3. Keep the existing authenticated-read, project-metadata and secret-read configuration. Set `KEEPSAVE_RUST_SECRET_WRITES=1` and supply `KEEPSAVE_RUST_SECRET_WRITER_DATABASE_URL` privately for the dedicated login on the same local database. This opens up to two more connections. No additional wrapping or signing key is needed.
4. Check `/readyz` and perform one synthetic create and update. Missing or excessive grants prevent startup. A later mismatch makes readiness unavailable. A compromised writer can access wrapped project keys, append restricted records and advance the audit head. Treat it as a trusted control-plane identity.
5. For the development UI, run the following from `frontend` with the same-origin API base and an operator-controlled loopback port.

```sh
KEEPSAVE_RUST_SECRET_WRITE_PROXY=1 KEEPSAVE_RUST_PUBLIC_PORT=18080 \
KEEPSAVE_API_PROXY=http://127.0.0.1:8080 npm run dev -- --host 127.0.0.1
```

The proxy only routes a canonical collection POST or item PUT for this switch. It requires an unencoded JSON request with one Content-Length between 1 and 1,048,576 bytes. Reads, login, delete, batch and restore keep their own routing. The static frontend bundle requires a separately configured same-origin API gateway.

### Commit, conflict and rollback

The project barrier precedes a fresh revision check. Inside the transaction Rust appends a `secret.created` or `secret.updated` audit link and a local `vault.event` job. It unwraps the active project data key and seals the submitted value with a fresh 12-byte random nonce. An owner-installed function checks the key, actor, project, current revision and both receipts in the same transaction. It updates the current row and appends the matching encrypted revision. The old rows remain immutable. A failed write rolls back all four effects.

When `expected_revision` is stale, the response is 409 `CONFLICT`. Cancel the stale edit, reload, compare the current revision and make a deliberate new edit. Omitting the revision or supplying null keeps Go's unconditional-update behavior for older clients. A duplicate creation currently returns Go's 500 `INTERNAL` response. It does not create an extra revision. Do not retry a failed or disconnected save automatically. Verify the latest revision and audit trail first.

For rollback, remove the write proxy switch and drain the Rust writer. Restart Rust without `KEEPSAVE_RUST_SECRET_WRITES` or the dedicated writer connection. Keep the read profiles if desired. Have Go verify the audit chain and prior revisions before routing further writes to Go. Retain all wrapped keys, committed jobs and revisions. The role can remain offline until a trusted database operator removes its access. No data conversion is needed.

## Session revocation and logout

Both session writes are disabled by default. They use the same tracked human session and RS256 policy as the read API.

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

## Check encryption compatibility before value reads

Run these checks from `backend-rust` in a disposable build environment with Go 1.27.5 and Rust 1.99.1. Use a writable, executable location for the test peer. The helper links the local [Go crypto package](../backend/internal/crypto/crypto.go) through a test-only module. Synthetic keys and payloads travel over pipes. There is no need to point the tests at an existing installation.

```sh
(
  set -eu
  peer_dir="$(mktemp -d)"
  export KEEPSAVE_GO_CRYPTO_REFERENCE="$peer_dir/go-crypto"
  trap 'rm -f "$KEEPSAVE_GO_CRYPTO_REFERENCE" && rmdir "$peer_dir"' EXIT
  (cd tests/go-interop && CGO_ENABLED=0 go build -mod=readonly -trimpath -o "$KEEPSAVE_GO_CRYPTO_REFERENCE" .)
  cargo test --locked --features go-interop --test vault_interop
)
```

The [cross-language tests](tests/vault_interop.rs) have Go open a Rust-produced envelope, check the audit subkey, encrypt the bytes again under a fresh Go data key and send that envelope to the [Rust reader](src/vault_crypto.rs). Both layers use the existing AES-256-GCM format with a 12-byte nonce, a 16-byte suffix tag and empty associated data. The suite checks empty, Unicode, binary and large inputs, retained envelopes, incorrect keys and damaged input. Stop on any failure. With writes enabled, the runtime uses this same sealing path on submitted values. Only Go creates and rotates project data keys.

## Compare authenticated reads and writes with Go

Build the reference server from the same checkout. Supply PG_BIN, KEEPSAVE_RUST_TEST_BINARY and your Robot Python as in the public suite. The write suite also uses the Go crypto peer to seed an encrypted legacy name. Build it beside the Go server and retain it until Robot exits. Set KEEPSAVE_GO_TEST_BINARY to the **absolute** path of the built Go server. On Linux, the differential suite runs as a non-root user inside a network namespace containing only loopback, since the reference Go server binds all interfaces. For example, from the repository root with an executable build directory:

```sh
export KEEPSAVE_GO_CRYPTO_REFERENCE="$(dirname "$KEEPSAVE_GO_TEST_BINARY")/keepsave-go-crypto"
(cd backend-rust/tests/go-interop && CGO_ENABLED=0 go build -mod=readonly -trimpath -o "$KEEPSAVE_GO_CRYPTO_REFERENCE" .)
(cd backend && CGO_ENABLED=0 go build -mod=readonly -trimpath -o "$KEEPSAVE_GO_TEST_BINARY" ./cmd/server)
unshare --user --map-current-user --net --keep-caps sh -ec \
  'ip link set lo up; exec python3 -m robot --outputdir "$1" backend-rust/tests/auth_parity.robot backend-rust/tests/revocation_parity.robot backend-rust/tests/metadata_parity.robot backend-rust/tests/secret_read_parity.robot backend-rust/tests/batch_history_parity.robot backend-rust/tests/secret_write_parity.robot backend-rust/tests/workload_safety.robot' \
  parity "$REPORT_DIR"
```

Set REPORT_DIR to a fresh local report directory. The suite creates a private PostgreSQL cluster, starts Go to run its actual migrations, issues synthetic accounts and credentials via the Go API, and starts Rust with a separate read-only role. Each comparison sends the same request to each binary and checks HTTP status, complete parsed JSON and the scenario's expected result. Reports log the route and statuses. [Scenarios](tests/auth_parity.robot)

The [revocation suite](tests/revocation_parity.robot) clones the seeded database before either implementation changes it. It compares identical authenticated requests, session status, exact HMAC head and revision, audit contents and outbox events. Each implementation generates its own row IDs and timestamps. Controlled failures check rollback and recovery. A lock-order test reproduces a revoke waiting behind a successful logout. Go restarts against the Rust database to verify the final chain. Run with `KEEPSAVE_PARITY_TIMEZONE=Asia/Bangkok` and again with `KEEPSAVE_PARITY_TIMEZONE=UTC`, each using a fresh report directory. The fixture supplies both private URLs and a generated audit key.

The [metadata suite](tests/metadata_parity.robot) uses the same Go-migrated database for both servers. It compares HTTP status and complete parsed JSON against Go and checks the expected outcomes independently. It covers every organization role, credential precedence, scoped keys, deleted history, a 101-revision Go journal, a separate synthetic tombstone with no actor, missing and excessive privileges, outage and recovery. For concurrent checks it observes both requests blocked on the same subject in PostgreSQL before changing authority. The revocation suite also enables both features together on cloned state, revokes a login, and tests both readers with the revoked login and a surviving sibling.

The [current secret read suite](tests/secret_read_parity.robot) clones the seeded database before comparison, including rotation, deleted entries and a deliberately invalid synthetic revision. It compares status, parsed JSON, chain links, audit details and queued job payloads. Error checks include failed final-row inserts, expired credentials during an audit wait, inaccessible references and database loss. Concurrent Go and Rust lists share one database and are checked against serial Go reads. The suite restarts Go on the Rust database to verify the final chain. Reports contain counts and outcomes. Keep raw request bodies, key files and values out of diagnostic output.

The [batch and historical suite](tests/batch_history_parity.robot) extends the same isolated fixtures. It verifies both switches separately and together, then compares status, complete parsed JSON, the audit chain and outbox jobs. It covers the 100-key and 4 MiB limits, pre-rotation reads, hidden or deleted entries, credential changes during lock waits, and rollback when decryption or event insertion fails. The suite restores ordinary current-read grants and verifies Go accepts the chain at restart.

The [write suite](tests/secret_write_parity.robot) exercises independent Go and Rust writers on matching clones, then makes them operate on one vault. It compares application fields, status, immutable revisions, ciphertext/nonce consistency and audit and outbox effects. It verifies generated IDs and times against each database and independently recomputes the expected audit hash. It also checks cross-decryption, key rotation, stale updates, same-revision races and failure recovery. Compare the two actual database states rather than expecting identical ciphertext.

## Public milestone on 3 December 2026

Rust 1.99.1 passed formatting, Clippy with warnings denied, its unit tests and a locked offline build. Nine Robot Framework 7.4.2 scenarios passed on PostgreSQL 16.15. The tests exercised the read role, a database stop/restart, the redirect contract, malformed identifiers, rate limits and clean process shutdown. A separate Vite proxy test exercised route selection, local Host and peer checks, credential handling and outages. The proxy also worked with the Vite 6.4.5 lockfile from the existing frontend working tree. Requests through a real Vite server, Rust process and disposable PostgreSQL instance returned the seeded public origins (200) and the disabled-project response (404).

The application source for this branch starts at 24da425. The older November frontend and Robot receipts belong to their respective Go-based working trees. This Rust milestone covers local HTTP and database behavior. Production routing, authentication, vault cryptography, writes, recovery and the optional agent platform remain on the migration plan.

## Authenticated-read verification, 3 December 2026

The authenticated suite ran ten scenarios against an unmodified Go server built from this repository and the Rust candidate, on PostgreSQL 16.15. In each of Asia/Bangkok and UTC, 43 paired requests matched on HTTP status and parsed JSON: 15 successes, 24 unauthorized, two forbidden and two service-unavailable responses. Nine public-route regressions also passed. The tests use Go-issued human sessions, a scoped API key and a Go-issued leased agent credential. They exercise stored-session expiry and hash mismatches, logout, loss of membership, live and revoked agent leases, and database outage/recovery.

The supported comparison uses synchronized RS256 verification keys. Rust reads key status from PostgreSQL on each request. Go keeps its loaded keys in memory, so rotation across running instances and restart behavior require a separate comparison before an external cutover. A database outage can also change the precise refusal status for an invalid signature because Rust needs the public key lookup before checking it. Both services deny access. At this milestone all vault reads and writes still used the Go service.

## Revocation verification, 26 December 2026

On the migration branch, the local Robot Framework 7.4.2 run on PostgreSQL 16.16 passed nine public scenarios, eleven authenticated-read scenarios and twelve revocation scenarios. The two authenticated suites passed again in UTC. Each timezone included 26 sequential write comparisons with full response and state checks, two further unavailable-database comparisons, concurrent requests and a verified Go restart. Database-generated row IDs and timestamps differ by design. The comparisons require the same session flags, HMAC links, head revision, audit metadata and outbox payloads.

The local Vite/browser check signed in through Go, stopped that disposable Go process, revoked another session through Rust, refreshed the list and signed out. Both mutations returned 204. The database recorded two new audit events and two corresponding jobs. Go accepted the chain at restart and rejected the old login. New sign-in and provider discovery still require the Go API. External release acceptance, large production histories and coordinated key rotation remain open.

## Project and revision verification, 26 December 2026

KeepSave #224 passed all 52 Robot Framework 7.4.2 scenarios separately in Asia/Bangkok and UTC on PostgreSQL 16.16. Each run included nine public tests, eleven authenticated list tests, thirteen session tests and nineteen metadata tests. Across the metadata and combined session scenarios, each timezone included 42 project-detail and 85 history comparisons against the unmodified Go server. HTTP status and parsed JSON matched on all 127 pairs. Six pairs per run waited for a database lock while membership, session or API-key access changed.

A visible browser using Vite and synthetic accounts exercised sign-in, project selection and the history panel. Loopback observers verified that Go handled login and secret listing, while Rust served project detail and revision summaries. The panel showed the update and creation in descending order without the test value. The check left restore untouched. These results cover the local PostgreSQL profile. Production routing, key rotation across running instances, and alternate database engines require separate acceptance.

## Current-value verification, 26 December 2026

KeepSave #225 first passed the two-way encryption tests at `034643d`. The final local comparison used the same crypto implementation, Rust 1.99.1, Go 1.27.3, PostgreSQL 16.16 and Robot Framework 7.4.2. The reference backend tree remained unchanged.

| Time zone | Full Robot suite | List pairs | Individual pairs | Matched read events and jobs per server |
| --- | ---: | ---: | ---: | ---: |
| Asia/Bangkok | 71/71 | 62 | 61 | 73 each |
| UTC | 71/71 | 62 | 61 | 73 each |

All 246 current-value request pairs matched on HTTP status and parsed JSON. Each run included eight comparisons with an observed lock wait. Two issues fixed during review now have regression tests. When an API key expired during an audit wait, Rust initially returned an extra row. Go also replaced each malformed byte of a quoted import separately, which affected string and size accounting. The corrected behavior passed in both time zones.

A separate mixed-writer test compared two simultaneous Go and Rust lists against serial Go reads, including all four committed audit links and jobs. The visible local browser kept synthetic secrets masked, retrieved the rotated revision through the app client, and displayed its history. After Rust stopped, Go accepted the audit chain and returned the same current value. The tests cover the described local profile and do not qualify the extra expansion limits as equivalent to Go.

## Batch and historical verification, 26 December 2026

KeepSave #226 used Rust 1.99.1, Go 1.27.3, Robot Framework 7.4.2 and PostgreSQL 16.16 on private loopback. The reference Go backend tree remained unchanged. The following counts cover HTTP status and complete parsed JSON on the two new routes. Redirects and the pre-existing route regressions are counted separately from those pairs.

| Time zone | Full Robot suite | Batch pairs | Historical pairs | Read events and jobs per server |
| --- | ---: | ---: | ---: | ---: |
| Asia/Bangkok | 90/90 | 100 | 66 | 157 each |
| UTC | 90/90 | 100 | 66 | 157 each |

All 332 paired requests matched. Each run checked seven pairs with observed lock waits, a batch of 100 distinct secrets, rollback on a failed final event, and revisions before and after rotation. Regression cases cover repeated JSON fields containing null elements, Unicode field spelling and changes to the active API key's permitted names while a batch waits. The input comparison is scoped to bounded UTF-8 JSON. Do not rely on identical handling of ill-formed Unicode or oversized bodies.

The visible development app fetched only metadata when opening history. Explicit client calls returned ordered batch data and the requested values for revisions 1, 2 and 3. The test found no synthetic value in local or session storage. After disabling both features and revoking the historical grant, current reads still worked. Go restarted on the same database, accepted the audit chain and served both original routes. These were synthetic local checks. Deployment and production key custody require separate review.
