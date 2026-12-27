# KeepSave threat model — vault and harness-neutral access candidate

![KeepSave — Your secrets. In the right orbit.](assets/keepsave-header.svg)

Reconciled 2026-10-04 (Asia/Bangkok) against the published source candidate.
Canonical project: `/mnt/data/company/apps/KeepSave`.
This is a source/evidence update, not an independent security sign-off or a
production risk rating. Historical May audit findings remain in
`docs/audits/`; they must not be treated as the current implementation state.
The [acceptance ledger](validation/2026-10-02-harness-neutral-platform/ACCEPTANCE.md) separates
executed synthetic checks from review, provider UAT and operational gates.

## Assets and trust assumptions

Protect wrapping keys, project key versions, current/historical plaintext,
encrypted backups and snapshot material, human session authority, API-key and
agent parent lineage, organization membership, immutable audit identity and
broker credentials, OAuth families, proof delivery material, ephemeral results and enrolled runner identity. Identity and resource metadata can remain plaintext;
not every database column is encrypted.

The browser, SDK, CLI, model, skill text, repository content and client-reported
harness identity are untrusted. Authentication identifies a caller; stored
resource resolution and live policy authorize an operation. The control host,
trusted recovery CLI, database service and configured wrapping-key provider are
operational trust dependencies. AES-GCM mitigates stolen ciphertext and
tampering; it does not protect against a compromised API process that has key
access. A hostile database operator can alter authoritative permissions or
remove entire history; HMAC chaining is tamper evidence within its key-custody
assumptions, not an external immutable receipt service.

The intended application uses same-origin TLS at `app.keepsave.draveniq.dev`;
marketing at `keepsave.draveniq.dev` stays static. No app production deployment,
provider application or runner isolation is established by this change.

## Current threat/control matrix

| STRIDE | Threat | Current control / source | Practical limit / remaining acceptance |
|---|---|---|---|
| S | Forged human token or legacy expire-only JWT | `auth/auth.go`, `service/session_service.go`, API middleware require tracked active sid/jti and token hash; 24h maximum. | HS256 signing secret and trusted DB remain critical. No human refresh flow; drain old binaries at cutover. |
| S/E | Replayed or revoked human session | Session list/logout/owned revoke; database checks on each admission. Identity tests cover foreign targets, unavailable DB and rollback. | Already-admitted work may complete. Provider UAT and operational outage exercise remain separate. |
| S | Social callback identity substitution | One-use state/PKCE, configured exact callbacks, Google identity verification and GitHub verified identity/email handling. | Fixtures do not prove operator configuration or real provider behavior. |
| E | Automatic email linking or canonical collision grants another account | Migration020 canonical identities refuse ambiguity; explicit provider link requires originating active recently authenticated session. | Existing collisions need operator resolution; no automatic merge. |
| E | Open signup creates operator privileges | Registration grants identity only; explicit transactional workspace create/admin membership. Immutable user-ID operator grant requires trusted CLI. | No global permission from an email claim; deprecated email-admin configuration is rejected. |
| E | Wrong project/tenant, viewer credential read, forged resource IDs | Stored resource and policy checks in `repository/authority_store.go`, project access and authorized services; actual-router denial tests. | Legacy compatibility adapters are inventoried; they cannot be assumed migrated. |
| E | Original project owner bypasses workspace demotion/removal | Personal owner authority applies only while organization is NULL; assigned project authority uses current membership for sessions, keys and policy. | Regression covers demotion/removal and personal compatibility; explicit cross-org transfer is deferred. |
| E | Workspace assignment steals foreign project or broadens old delegation | Stored owner + destination administrator, active project, same-org idempotency, cross-org refusal, source key/lease revocation in one transaction. | No implicit account/workspace/project bootstrap. |
| E | Lease or token broadens parent project/environment/keys/expiry | Parent identity and live lineage, persisted issuance and revocation, legacy scope adapter; `agent_token_service`, `policy`. | Vault leases are distinct from broker run grants. Granted plaintext cannot be recalled. |
| E/I | Private workspace template is exposed or changed by a removed creator | Current stored membership for read/list/apply, current admin for workspace mutation, personal creator for personal mutation, strict human session; required metadata audit/outbox transaction. | Template defaults are ordinary configuration: use placeholders, not live credentials. Core global publication is refused; builtins remain available. |
| T/R | Secret edit lacks a version or success is audited after failed mutation | PostgreSQL vault transaction joins current mutation, immutable revision, required audit and outbox; fixtures force audit failure. | PostgreSQL-only guarantees; unsupported versioned history/recovery refuse 503. No old writer may resume after enrollment. |
| T | Concurrent restore/edit silently loses a newer value | Project serialization and expected current revision; restore appends rather than overwrites history. | Callers must supply explicit restore preconditions; stale revision returns conflict. |
| T/I | Rotation strands history or promotion snapshots | Versioned wrapped project keys retained while ciphertext/snapshot references remain; journal adapters and rotation/promotion tests. | Recovery material must be retained externally. No speculative key purge. |
| T/R | DELETE changes hashed audit identities through FK actions | Migration 023 preserves immutable audit project/user IDs; project tombstones retain resource identity. | Applied migration and restart-chain verification are required; never recompute prior hashes to hide a mismatch. |
| I | Delete treated as erasure or restore resurrects a deleted credential | Secret/project tombstones deny active authority; no undelete in selected/version restore. | Encrypted history/key retention is indefinite in this release; revoked upstream secrets still need provider-side rotation. |
| T/I | Corrupt backup, wrong recovery key or partial recovery | Authenticated bundle verification, metadata preview, selected revision checks; CLI recovery refuses occupied/nonempty-schema targets before migration. External-file seven-check isolated recovery passed. | External key custody and production backup storage operation remain release gates. Recovery excludes authority. |
| T/R | Duplicate jobs or stale worker acknowledges another attempt | `internal/jobs` leases, fencing, bounded retries and persisted uncertain states; PostgreSQL queue tests. | External effects are not atomic with DB; uncertain attempts require reconciliation. |
| T/I | Backup retention deletes only recoverable copy or hides failure | Opt-in scheduling, verified catalog dependencies, thirty daily/minimum two, manual bundles held; audited delete-pending before unlink and failure state. | Worker defaults off until recovery confirmation; no historical key deletion. Operational storage failure drill remains separate. |
| I | Secret/token in error, response, log or metrics | Safe error envelope and logging redaction; metadata-only history list/backup preview/session catalog. | Explicit vault reads/exports contain authorized plaintext. Broker source keeps provider credentials in custody; live provider/canary qualification remains pending. |
| I/D | User-controlled connector command/build or outbound webhook | Core composition disables connector build/execute/install/config generation and unfinished webhook operations. | Legacy source remains an inventory, not an approved runtime. Restricted runner synthetic contracts exist; actual separate-host isolation remains unqualified. |
| D | Oversized request / recovery bundle exhausts API | 1 MiB general body limit; exact recovery endpoints 90 MiB, corresponding proxy limit; bounded vault selections and worker resources. | No capacity/availability numbers are measured yet; Database-backed run budgets exist; multi-replica capacity/fault acceptance remains pending. |
| S/I | Forged proxy origin/IP or leaked application token | Explicit trusted-proxy list, allowed origins, TLS/reference security headers; proxy does not log OAuth callback query. | CORS is browser isolation, not caller authorization. Host/browser compromise can steal a valid bearer token. |
| E | Unfinished integration advertised as enforced policy | Core capability refusal for the legacy MCP Hub, AI, policy metadata, legacy OAuth, enterprise SSO, replay and plugin execution. The separate delegated MCP protocol is opt-in. | SDK/widget/CLI compatibility UAT is separate. `core.json` covers maintained management routes, not every legacy route or protocol envelope. |

The source paths are intentionally file-level because this working tree changes
rapidly. Exact executed evidence and dates belong in the acceptance ledger rather
than stale line-number claims. The Field Twist mark and violet/mint visual identity
do not alter a trust boundary or supply evidence of security acceptance.

## Harness-neutral additions — implemented controls, pending qualification

The following source controls exist in the published, untagged candidate. The
[current acceptance ledger](validation/2026-10-02-harness-neutral-platform/ACCEPTANCE.md)
records synthetic evidence; they do not establish deployed mitigations.

| Threat | Local control | Remaining boundary |
|---|---|---|
| Token replay/resource substitution | New opaque OAuth path: exact canonical resource/client/issuer/callback, S256, atomic code consumption, refresh-family rotation/replay revocation, current browser parent checks | Exact native client negotiation and real consent remain unqualified; no dynamic registration |
| Removed/rejoined member retains authority | Sorted subject/project barriers and member authority epochs; revision-bound scoped offboard snapshot/execution; full dependent grants/runs cascade | Unrelated org/personal authority remains; old returned data cannot be recalled |
| Last login method removed / proof theft | Remaining-method recent successful auth, hashed 256-bit purpose/account proofs (contact/recovery 15 minutes; invitation 24 hours), expiry/attempt bounds; successful recovery atomically invalidates delegated/browser/link authority | Real SMTP acceptance gated; verified contact does not attest a person |
| Proof leakage / repeated uncertain send | Vault-encrypted ephemeral delivery; ID-only jobs; clear browser fragments; STARTTLS certificate-verified SMTP; uncertain sends not automatically replayed | SMTP accepted is not delivered; operator mailbox/SMTP trust remains |
| Audit/export exfiltration | Safe typed-reference projection, current admission/download, repeatable-read bounded snapshot, fenced publication, one-hour expiry | Raw legacy journal access is separately authorized; no immutable external notarization |
| Wrong repository / altered profile | Stored binding/commit/client-family grant, independently approved source/profile/package digests, current policy/epoch checks at admission and broker redemption | Minimal fixed pilot profile; no universal harness/device enforcement |
| Provider credential escape | Broker-held GitHub App keys/tokens; structured allowlisted tree/UTF8 file requests; no arbitrary upstream URL/header; bounded safe results and canary tests | API/broker/control-host compromise can obtain keys; live GitHub custody UAT still required |
| Stolen runner ticket / duplicate dispatch | Direct TLS1.3 verified enrolled client certificate, short ticket bound to attempt/fence/run/digests/nonce; atomic redemption; current revalidation | Certificate identifies supervisor, not hardware; external effects are not exactly-once |
| Connector host/network escape | Rootless Podman reference, readonly filesystem, Unix-only relay, networknone, CPU/memory/PID/scratch limits, no host credentials or engine socket | Actual kernel/runtime enforcement is unproven here; current host refuses missing CPU delegation |
| Revocation followed by delivery | Current-authority result read, encrypted run-bounded result storage, separate external outcome/publication state; explicit cancel | Already-admitted provider calls may finish; downloaded content remains available to recipient/model |
| Instruction/package tampering | Immutable instruction-only source, native tree manifests and digest-bound independent approval; no executable skill scripts | Native copies/metadata checks do not attest device or prove harness behavior |

GitHub social sign-in and GitHub App connections have separate identities and
credentials. Model-provider credentials and subscription sessions are not held
by this broker. Self-hosting KeepSave does not make the harness's selected model
local; permitted repository content still reaches that model.

Lifecycle metadata is separate from credential-value revisions and contains
only declared dates/provenance/responsibility. Recovery v2 adds encrypted lifecycle
metadata with explicit current-member or isolated-custodian mapping. It imports
no source identity/delegation/run/approval/session authority or ephemeral results.
Legacy missing lifecycle metadata remains unknown, and retained key/history
references prevent speculative purge.

## Review and operational gates

Independent Security Engineer/Tech Lead review is pending for Type-1 changes.
The October 3 main/develop CI runs were observed failed on October 4; see
[CI_PERMISSIONS](CI_PERMISSIONS.md) for dated links and subsequent-revision handling.
Before production require real Google/GitHub/SMTP and exact-client/GitHub-App UAT,
actual separate-host isolation, coordinated migration/session/
journal cutover, independent external-backup isolated recovery, deployment TLS/
origin validation, outage/restart/upgrade tests and supported-client contracts.
No unmeasured residual-risk score, throughput, uptime or exactly-once claim is
made. See [architecture](ARCHITECTURE.md), [core ADR](adr/0028-core-identity-and-vault-release.md)
and [self-hosted reference](../deploy/self-hosted/README.md).

## Local Rust migration candidate (3 December 2026)

The opt-in public API uses its own loopback listener and local PostgreSQL connection. Its widget query requires only the project id, enabled flag, deletion status and allowed origins. Grant its database role SELECT on those columns alone. It has no vault master or user-session verification key. Group missing, disabled, tombstoned and failed reads under the existing public refusal. Apply the dedicated limit to the socket peer before parsing the identifier. A proxy would collapse multiple callers into one peer. The optional Vite development proxy forwards just the public GET path to the fixed loopback host, without client credentials. External routing, per-client ingress limits and TLS are separate installation work. The scope and staged handover are recorded in [ADR-0030](adr/0030-incremental-rust-backend.md).

## Rust human metadata reads (local opt-in)

With KEEPSAVE_RUST_AUTH_READS=1, the local Rust listener receives human Bearer tokens on the project and account-session lists. The supported installation uses Go's RS256-only verification policy. Rust needs the current public verification keys and specific metadata columns for users, sessions, projects and organization membership. Keep signing keys, vault keys, ciphertext, passwords and token values out of grants, responses and logs. Verify the signature and the exact live session record, including its stored token hash and expiry, before selecting a projection restricted to that subject. One repeatable-read snapshot binds authentication and the returned rows. A newly admitted request after a committed revocation or membership removal sees the new state. Already delivered data remains with its recipient.

The public Vite bridge strips credentials. Separate session and project switches select specific authenticated routes below. Exercise project-list reads directly on the local Rust listener. Current-value reads have an additional local switch and separate credentials below. External credential forwarding, production ingress and HS256 cutover require separate acceptance.

## Rust project detail and revision history (local opt-in)

Project detail accepts a tracked human session. History accepts a session or a project API key. When the history request carries both, a nonempty key wins even when invalid. Reject an incorrect project, action or explicit environment. Hide a mismatched secret name or actual environment behind the same 404 as a missing live secret. A human with current project access can still see a deleted entry's revision metadata. Never read vault payloads, historical values, nonces or wrapping keys for either response. Secret names, project membership and revision actors are themselves sensitive. Keep metadata out of shared caches and diagnostic logs.

The reader can check a presented API key digest and acquire row locks using two owner-installed functions. Restrict their schema and execution to the designated role. Both fix the search path and qualify table references. The reader has no direct grant on stored API-key hashes. Startup and readiness check for missing and excess privileges on application tables. A trusted administrator must still supervise function ownership, definitions and role changes. A compromised reader could enumerate permitted metadata and cause lock contention.

After admission, take ordered subject, organization, project, membership and credential locks in a new READ COMMITTED transaction. Reject changes to project ownership or organization, inactive membership, a revoked session or a missing parent key. Recheck the exact session or the current key scope under lock. Use the actual journal environment and name regardless of any client hint. Stop on a lock failure. Bound waits, keep the transaction local and release it before sending metadata. A later revocation cannot retract data already delivered.

The project Vite switch sends only the selected credential to the configured loopback port. Use a trusted development host, same-origin requests and synthetic accounts. Do not expose the proxy. The opt-in rejects bodies, encoded route spellings, unexpected hosts, redirects and duplicate selected credentials. Keep individual revision values, collection reads and restore operations on Go.

| STRIDE threat | Local control and evidence |
| --- | --- |
| Spoofing and elevation of privilege | Verify the selected credential and recheck current authority after the wait in `backend-rust/src/project_metadata.rs:74` and `backend-rust/src/project_access/key.rs:69`. Robot changes membership, sessions and key grants while both readers are blocked. |
| Tampering and repudiation | The reader lacks mutation grants. `backend-rust/sql/check-project-metadata.sql:1` checks effective privileges. Robot compares the audit head and event counts around reads. Reading metadata is not an audited mutation. |
| Information disclosure | Limit key lookup to the presented digest in `backend-rust/sql/project-metadata-grants.sql:17` and revision output to the fields in `backend-rust/src/project_metadata.rs:134`. Verify the selected credential and trusted local origin at `frontend/vite.config.ts:114`. |
| Denial of service | The per-peer limiter, bounded body inspection at `backend-rust/src/project_access/key.rs:213` and transaction timeouts at `backend-rust/src/project_access.rs:71` limit work. The exclusive project lock still serializes competing readers. |

## Rust current secret reads (local opt-in)

KeepSave #225 widens the local trust boundary. With the current-value switch enabled, Rust handles the existing master key, unwrapped data keys, plaintext values and chained read events. Keep the process and its loopback port under the same control as the Go vault. Never supply real material to the comparison fixtures. The existing metadata role must retain its restrictions. Give a distinct local role access to the current journal projection and restricted read-event writes only. A holder of the master key is trusted for the installation, regardless of SQL restrictions.

| STRIDE threat | Design and required check |
| --- | --- |
| Spoofing and privilege elevation | Enforce current session, role, API key or leased-agent authority under ordered locks. Compare denied, revoked and narrowed grants before any secret is returned. See `backend-rust/src/secrets/authority.rs:125`. |
| Tampering | Use the existing AES-256-GCM envelopes, the revision's own wrapped key and the matching project. Reject invalid envelopes. Test both language directions on synthetic data before implementing HTTP reads. See `backend-rust/src/vault_crypto.rs:38`. |
| Repudiation | Each admitted value requires its own atomic audit-chain and outbox event. Check rollback on failure and verify the chain with Go after Rust commits. See `backend-rust/src/secrets/events.rs:26`. |
| Disclosure | Keep values out of errors, logs, caches, redirects and test reports. Restrict private key files. Clear decrypted buffers on drop where possible. A delivered response and runtime copies cannot be recalled or guaranteed erased. See `backend-rust/sql/secret-read-grants.sql:68`. |
| Denial of service | Bound transaction waits, the raw collection size and reference expansion. A busy reader can hold the project or audit lock. Keep ingress local. See `backend-rust/src/secrets/resolve.rs:78`. |

## Rust batch and historical reads (local opt-ins)

KeepSave #226 extends the trusted value service in two independent steps. The batch endpoint reads current values with the existing role. Historical retrieval widens the database boundary to retained ciphertext, including keys predating rotation. Install its additional function only for the historical profile. Require the existing Go-migrated journal, synthetic inputs for qualification and the same private master-key handling as current reads.

| STRIDE threat | Control and required evidence |
| --- | --- |
| Spoofing and elevation | Require editor or stronger and current scoped authority. Leased agents may read a batch within scope. They cannot retrieve historical values. Test initial denials and access changes during waits. See `backend-rust/src/secrets/authority.rs:125`. |
| Information disclosure | Collapse hidden names into missing keys. Read a historical revision only for a live secret in the authenticated project. Check tombstones, other tenants, limited keys and revoked grants. Keep names and values out of request diagnostics. See `backend-rust/sql/historical-read-grants.sql:4`. |
| Tampering and repudiation | Authenticate both encryption layers with the revision's own key. Record the requested revision, including after rotation. Verify rollback on a failed read or failed event and Go's chain check at restart. See `backend-rust/src/secrets.rs:185`. |
| Denial of service | Bound batch input, key count and encoded result including missing names. Deduplicate before reading. The development proxy must never replay an audited request or follow an upstream redirect. See `backend-rust/src/secrets.rs:470`. |

## Rust secret creation and updates (local opt-in)

KeepSave #227 adds a dedicated login for POST and PUT. The Rust process already holds the master key in the value profile. With secret writes enabled it can also create encrypted rows, change current values and append revisions. Isolate this process and its loopback port like the Go vault. No other profile should acquire mutation rights.

| Threat | Required controls and tests |
| --- | --- |
| Spoofing and privilege elevation | Recheck the tracked human session or write key after locking current project authority. Require editor or stronger and enforce actual environment and name. Deny agents, read-only keys and cross-project writes. See `backend-rust/src/secrets/authority.rs:125`. |
| Tampering and races | Use Go's existing envelope format, current data key and a fresh random nonce per write. Serialize the revision check and append. Verify Go can decrypt Rust writes after rotation, that previous journal rows remain unchanged and that a stale writer cannot win. See `backend-rust/src/vault_crypto.rs:56`. |
| Repudiation | Commit the current row, immutable revision, chained action and local job atomically. Test injected failures, partial writes and Go verification at restart. See `backend-rust/sql/secret-write-grants.sql:52`. |
| Disclosure and denial of service | Bound input before taking locks. Do not log bodies, values or private material. Return only the normal committed projection. Disable redirects, automatic replay and fallback for requests that may have committed. See `backend-rust/src/secrets/writes/input.rs:13`. |

## Rust session revocation and logout (local opt-in)

The session revocation profile lets Rust update the revocation flag and append identity events alongside authenticated reads. It receives a separate PostgreSQL login and the existing derived audit-chain key via a private file. Possession of that key is sensitive because it authenticates audit entries for the whole installation. The process verifies the existing nonempty chain at startup. It needs access to the canonical audit fields for that check. Treat this host like the Go control host. The session-only profile has no need for the master key, signing keys or secret values. The current-value profile changes this boundary as described above.

The write path accepts a tracked RS256 human session. It locks the same user and owned session rows as Go, then rechecks live caller binding and expiry before the transition. The audit head is locked last. Revocation, the chained audit record and the local identity job must commit together. A second remote revoke is idempotent. A self-revoked credential fails the next admission. On a lost response the account UI checks current state before retrying. A dedicated owner-installed SQL helper locks only named rows. Restricted views permit only the revocation direction and scoped event inserts. Keep the writer separate from the public reader, restrict both to the same local database, and take the writer offline if its audit material or database identity changes.

With `KEEPSAVE_RUST_SESSION_PROXY=1`, the development server forwards the Bearer header for the session list, owned revocation and logout to a trusted loopback port. A local process that takes over that port could receive a credential. Use an isolated development host and synthetic accounts. The proxy checks the local socket peer, Host and any supplied Origin, sends body-free canonical paths, drops query parameters and rejects redirects. On timeout or disconnect it returns an error and leaves reconciliation to a fresh read. The database writer can inspect audit metadata and update the head. Keep access to that role and the chain key inside the control-host trust boundary.

## Workload onboarding and vault hygiene · 27 December 2026

This extends the Go control API with a metadata-only preview and self-reported workload status. The Go and Rust writers retain the existing ADR-0001/0004 envelope. See the [change record](design/2026-12-27-workload-safety/README.md).

| Threat | Control and evidence required |
| --- | --- |
| Spoofing and privilege elevation | Preview and status inspection require the same active human project owner and organization authority as issuing a key. Lock current authority before querying names. A workload can only report against its own live key, in the matching project. Deny sessions, revoked or expired keys and cross-project reports. Test both HTTP admission and the post-lock check. |
| Information disclosure | Query current names and environments only. Use the server matcher and show only the matching subset. Never fetch values for a preview. Keep the one-time issued credential out of storage, error text and logs. Always mark sensitive responses no-store. Check an isolated built browser and zero secret-read event delta. |
| Scope crossing into account-wide features | The application directory and agent summary lack a target secret name or environment. Before entering these handlers, reject environment-bound keys and require an unqualified action matching the method. Preserve human sessions. Verify allowed legacy actions and refusals at the HTTP boundary. The all-key, all-environment choice must disclose these existing account-wide effects. |
| Unintended grants and overwrites | Default to one environment, short read access and named keys. Changing the request invalidates review. Make wildcards and legacy delete rights explicit. Never replay an uncertain write. Test 409 without changes to the journal, audit or jobs. |
| Repudiation and denial of service | A workload report is an untrusted claim, never authority or proof of availability. Only allow bounded enumerated input with server time. Keep one latest record per key and throttle updates. Commit the report, a reference-only event and job atomically. No provider request, address, error payload or free-form label. Test rollback, duplicate fields, throttling and revocation. |
| Tampering and key exposure | Keep AES-256-GCM with fresh random 12-byte nonces. Validate data and wrapping key sizes, shorten temporary secret lifetimes, prevent reuse within retained revisions of a key, and count journal usage without opening values. Preserve deletion tombstones and existing immutable history. Test Go/Rust interoperation, malformed records, duplicate nonce rejection, retained keys after rotation and recovery. A count of committed journal seals excludes abandoned operations and pre-enrollment history. |
| Residual access | Offboarding cannot recall client memory or revoke provider credentials. Separate vault revocation, local cache clearance, provider rotation and downstream verification. Never represent a checklist or a reported status as a provider-side action. |

Source and test anchors for this revision are listed below.

- Grant checks and wall-clock revalidation are in `backend/internal/service/workload_safety.go:50`, the names-only query in `backend/internal/repository/workload_safety.go:19`, and the account action restriction in `backend/internal/api/middleware.go:103`. See [HTTP checks](../backend/internal/api/workload_safety_test.go) and [account boundaries](../backend/internal/api/workload_scope_test.go).
- The report input boundary is `backend/internal/api/handlers_workload_safety.go:59` and persistence begins at `backend/internal/service/workload_safety.go:156`. [Migration 034](../backend/migrations/postgres/034_workload_safety.sql) installs the key-bound report and journal guards.
- Returned grants are checked at `frontend/src/components/KeyGrantForm.tsx:16`. The one-time display is in `frontend/src/components/ProjectAPIKeysPanel.tsx:19`. Cache invalidation and guarded writes are in `sdks/python/keepsave/client.py:176` and `:382`.
- [Go](../backend/internal/crypto/crypto.go), [Rust](../backend-rust/src/vault_crypto.rs), [backup verification](../backend/internal/vault/backup.go) and [writer readiness](../backend-rust/sql/check-secret-writer.sql) preserve the existing envelope. An unready listener must be taken out of traffic. The readiness check is not a per-write schema inspection.

## Workload release candidate · 27 December 2026

- The project launcher can link directly to a project’s API Keys page. It uses only project metadata. Never list or prefetch secret values to populate cards. Filtering, changing environments and cancelling edits must clear pending reveals and drafts. Verify with seeded desktop and narrow-screen interactions in the built application.
- The existing Applications directory needs its owner-scoped PostgreSQL schema in fresh installations. This is a metadata directory. Keep credentials out of URLs, restrict links to HTTP(S), prohibit remote icon loading and do not issue server-side requests. Reject cross-owner reads, edits, deletion and favorite changes, including restricted API keys. Preserve the existing human and bare-action limits. Require atomic reference-only audit and local job records for each PostgreSQL mutation. Test refusal and rollback on an unavailable audit store.
- An unavailable directory is distinct from zero entries. Preserve the Settings handoff when storage is unavailable. No change to the encryption algorithm, key hierarchy, activation gates or origin trust is authorized by these UI and packaging changes.
- The Linux archive must contain only allowlisted builds, public grant definitions, package metadata and reviewed documentation. Keep runtime settings, signing or wrapping keys, temporary databases, dependency caches and browser profiles outside it. Verify the unpacked hashes and execute that package on a disposable network before publishing the review branch.

## PR 119 · Decorative rendering and CI integrity

- Treat the horizon as decorative. It never represents a live lock, authorization decision, health result or security certification. Its source is a fixed local asset. URLs, form fields, pointer traces, session state, API results and secret values are not renderer inputs. An image or renderer failure must leave the form and navigation accessible. Keep the landing build separate from authenticated code. Registration and password login submit directly to the configured API with redirects refused, no inherited bearer token, no referrer and no browser cache. Re-mask a revealed password on page hide and submission. Cancel pending logins on navigation or page hide. Restore display hints from the same tab session only. Decoding profile hints grants no authority. Never restore a different account from an origin-wide profile cache. New tokens may only be held in tab storage or the page's memory. Artwork failure must preserve the form without triggering submission.
- Bound graphics work by visibility, user motion preferences and physical pixel dimensions. Avoid allocating a WebGL context for a hidden page. Stop drawing after cancellation or a context failure, and release partial allocations. A graphics failure must not cause a reload, retry loop or lost form input.
- Preserve the Go and JavaScript/TypeScript CodeQL analyses and existing SARIF uploads. The earlier pinned CodeQL action generated invalid pull request ranges. A separate Go analyzer reported success despite internal panics. Validate scan completeness independently from the existing advisory disposition of findings. Do not increase workflow token permissions or allow arbitrary report destinations.

### PR 119 · Existing server hardening

The optional native HTTP redirect must use the configured HTTPS application origin and refuse an absent or mismatched authority. Never use a request header to select an external destination. Require exactly one leading slash on the decoded request path. Reject backslashes and controls before redirecting. Reject a partial native TLS key pair or a redirect request without native TLS. Keep the self-hosted Caddy path unchanged. Only the same authenticated envelope formats and existing key hierarchy are in scope. Check the public key exponent and Vault retry timing before numeric conversion. Verify existing audit HMACs using the standard equal-length comparison without changing any stored representation. Pruning must also verify the locked durable head against the calculated chain tip before either re-anchoring or declaring no work. On disagreement keep the original head and rows. Test malformed inputs and retained hashes with synthetic fixtures only. The bundled CLI and doctor must also contact the directly configured endpoint only. Never forward a credential or replay an import to a redirect destination. A failed response must expose only its HTTP status, never arbitrary server text, redirect URLs or credential headers. Operators choose the direct API base. Reject ambiguous authorities and credentials in URLs before building a request. Project and environment arguments must not select an upstream, HTTP method, route or additional query fields. Use fixed API operations and validate the individual fields before attaching credentials. Select authority once per operation. The CLI uses a workload key only on secret reads, prefers it when both are present, and never retries a denial with a human token. Management and readiness require the applicable human session. Password login carries neither. CLI requests require HTTPS except for explicit localhost and loopback addresses. A password login must omit prior credentials, never echo a terminal password and emit one token only with explicit capture to nonterminal stdout. Treat that capture and any explicit pull or export as plaintext boundaries. Remove the CLI's own token and API key from the inherited environment before overlaying selected project entries. This prevents accidental inheritance, not access by a hostile same-user process. No new role, algorithm, deployment or authentication mode is introduced.

The self-hosted proxy uses a static upstream include, independent of user input and request headers. Keep the Compose service address in the image. The chart must point to its own backend Service. For native TLS require both certificate names, an explicit public trust bundle and hostname verification. Never mount the backend private key in the frontend. Proxy requests through the same NGINX route policies by default. Keep runner enrollment and monitoring private. Public NGINX must deny both runner enrollment and metrics, as Caddy does. The chart must not expose a new plaintext port. Smoke tests cover rendering and NGINX configuration, not a live installation.

### Rust authentication dependency

A separate lockfile scan identified [GHSA-h395-gr6q-cpjc](https://github.com/Keats/jsonwebtoken/security/advisories/GHSA-h395-gr6q-cpjc) in the earlier Rust decoder. The typed integer claims and explicit boundary checks remain. Keep RS256 as the only accepted token algorithm and use the library's local AWS-LC verifier. This adds a native build dependency, with no new network access, runtime key source or external service. The Go signing role, database roles, revocation checks, vault AEAD and stored data stay the same. Verify the locked dependency graph, typed claims, Go-issued sessions, denied and expired credentials, and encrypted records before routing traffic.
