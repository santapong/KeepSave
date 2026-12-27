# KeepSave follow-ups and qualification gates

![KeepSave — Your secrets. In the right orbit.](assets/keepsave-header.svg)

This tracker combines current qualification gates with dated technical-debt
observations. A committed delivery item needs a human-assigned **owner** from
[ROLES](ROLES.md) and a **due date**. Proposed role owners and relative milestone
order below are planning input until assigned; they are not promised deadlines.

**Cadence:** reviewed at the monthly ADR review (`docs/ROLES.md` §6). Items past due without an explanation get pulled into the next 30-day plan.

## Current reconciliation — 2026-10-04

Canonical project: `/mnt/data/company/apps/KeepSave`. Source candidate `6684aca`
was integrated to `develop` by `1021435` and published to `main` by `202cc5d` on
October 3 under bounded owner authorization. This is source publication, not a
tag, deployment, formal independent review or operational platform acceptance.
The October 3 main/develop CI runs were observed failed on October 4; inspect
[CI_PERMISSIONS](CI_PERMISSIONS.md) and exact subsequent-revision results.

Historical Phase A/B observations and closeouts below retain their dates. The
[current acceptance ledger](validation/2026-10-02-harness-neutral-platform/ACCEPTANCE.md)
and [implementation checkpoint](design/2026-10-02-harness-neutral-platform/README.md)
supersede contradictory current-state claims. Roles below are proposed delivery
owners; dates require human assignment rather than invented deadlines.

| Slice | Implemented/local evidence | Remaining acceptance | Proposed owner |
|---|---|---|---|
| G0 identity/vault | Tracked sessions, scoped permissions, retained revisions/keys, external encrypted recovery | Independent reviews, remote CI, real Google/GitHub consent, installation key/recovery/cutover | Security / Tech Lead / Backend / Operator |
| G1 authority/audit | Ordered stored authority barriers, member epochs, safe denials/read-only doctor, bounded audit search/export | Complete entrypoint review and full fault exercises; ownership drift denies, automatic rediscovery retry not claimed | Backend / Security / QA |
| G2 team vault/identity | Lifecycle/reminders, method safety, proofs/invitations/recovery, scoped offboarding, v2 recovery | Installation authenticated SMTP accepted-send, live proof/method/team UAT and worker operation | Identity / Vault / Operator / QA |
| G3 MCP/OAuth | SDK v1.8.0, stateless restricted lanes, resource-bound opaque public S256 clients | Exact Codex 0.153.3 and isolated Hermes 0.21.5 OAuth/tool/cancellation qualification | Protocol / QA |
| G4 broker/runner | GitHub App custody, bindings, immutable commit/client-bound runs, fenced operations/results, private mTLS and supervisor | Disposable live GitHub A/B/revocation/canaries and actual rootless isolation; observed host lacks CPU delegation | Broker / Runner / Security / Operator |
| G5 private artifacts | Single instruction-only SKILL.md, portable profiles, digest approvals, native candidate export/check/unpack | Native discovery/use/admin-control evidence; richer reference-file trees follow later | Automation / Protocol / QA |
| G6 operations | Control/runner references, trusted worker, bounded actual two-API revocation, pinned image receipts | Full two-API faults/upgrade/compatible rollback, production storage/Transit/TLS and measured capacity | Operator / QA / Tech Lead |

All new platform flags default off and guarantees remain PostgreSQL-only. Keep
status/cancel/revocation/audit/recovery available under admission kill switches.
The landing remains separate; the application domain is a deployment target.

| Historical item | Reconciled direction |
|---|---|
| #0/#9 mutation audit and S-M6 chain | Enabled PostgreSQL vault/platform mutations use required transactional audit/outbox and persisted chain continuity; best-effort historical advice is superseded |
| #2 backup integrity and #3 DEK rotation | Implemented and locally exercised, including external isolated v2 recovery and retained historical/promotion keys; installation drill remains |
| #5 self-approval | Exact revision/digest/current-epoch independent approval controls exist; independent human review is separate |
| JWT/scopes/workload identity | Browser sessions, API-key/agent lineage and enrolled runner source exist; production/native/host acceptance still pending, device attestation deferred |
| #0g CODEOWNERS | File exists with owner placeholders; hosted protection, new module coverage and independent reviewer assignment need verification |
| AWS/GCP KMS | Adapter source remains unwired; Vault Transit is the selected implemented reference, additional cloud KMS is deferred |
| Go SDK distribution | Local standalone module and CI contracts exist; remote package/module publishing is separate |
| Experimental services | Legacy AI/analytics, executable SSO, metadata policy enforcement, old OAuth, API-host execution and non-durable webhooks remain unavailable |

The [product backlog](design/2026-10-02-product-roadmap/BACKLOG.md) is historical
planning input; its former missing-feature status must be reconciled with G0–G6.
External secret delivery, arbitrary scripts/builds, model credentials, marketplaces,
remote attestation and multi-region operation remain deferred. Keep the Field Twist
identity and clear status labels as task-focused integration controls expand.

---

## Closed (v1.1.0)

- [x] **Nightly audit-log pruner wiring in `main.go`** — closed by `startAuditLogPruner` in `backend/cmd/server/main.go` + `AuditRepository.DeleteOlderThan` + table-driven tests in `backend/internal/repository/audit_repo_test.go`.
- [x] **KeepSave ↔ Seidr regression harness** — closed by `tests/e2e/seidr/` (docker-compose + stdlib-only Go tester).

---

## Closed (Phase 1 deployment sweep — 2026-05-18)

PR #54 / branch `claude/audit-deployment-plan-moSsk`. Cross-references in `docs/audits/AUDIT_2026-05-18_DEPLOYMENT_READINESS.md` §6.

- [x] **#0 Audit logging missing for Secret / Project / API-key mutations** — `emitAudit` wired into `internal/service/{secret,project,apikey,auth}_service.go`; `internal/service/audit_helper.go` is the nil-safe wrapper; `audit_helper_test.go` asserts rows are written.
- [x] **#0a Error responses leak DB / crypto internals** — 125 `err.Error()` leak sites migrated to `httperror.WrapError` per `docs/ERROR_HANDLING_STANDARD.md`; `internal/api/error_leak_test.go` is the AST-walking regression gate.
- [x] **#0b Embed widget accepts auth from any origin** — already landed in PR #50; this PR added the cross-origin CORS test surface that exercises the same boundary (`backend/internal/api/cors_test.go`).
- [x] **#0c No handler-level negative-auth tests** — ~42 cells across `internal/api/negative_auth_test.go`, `internal/service/negative_auth_test.go`, `cors_test.go`, `url_safety_test.go`. Covers the BLOCKER/HIGH surface; full 132-cell matrix remains for Phase 3.
- [x] **#0d / #5 Approver-cannot-be-requester invariant** — app-level `ErrSelfApproval` in `internal/service/promotion_service.go` + DB `CHECK` constraint in `migrations/{postgres,mysql,sqlite}/008_promotion_self_approval_check.sql`.
- [x] **#9 Audit-log assertion coverage gaps** — every new mutating-service test asserts the audit row; covered by the same test sweep as #0.

The following remain **open** because they are explicitly out of Phase 1 scope per the user's plan choices:

- **#1 AWS / GCP KMS adapters** — deferred per ADR-0016 (Vault-only this round). Tracked unchanged.
- **#0e Promotion feature-flag / kill switch** — not in Phase 1 scope. *Since closed — see "Closed (2026-06-09)" below.*
- **#0f CI permissions block** — already closed earlier.
- **#0g CODEOWNERS** — Phase 3.
- **#0h–0j Frontend follow-ups** — closed earlier in PRs #48/#49.
- **#0k Default expiration on `ks_` keys** — closed in Phase 3 (see below).
- **#0l `MustGet` panic refactor** — closed in Phase 3 (see below).
- **#2, #3, #6, #7, #8, #10** — unchanged.

---

## Closed (Phase 3 medium/low sweep — 2026-05-19)

Commits I–N on the same branch / PR #54. Cross-referenced in
`docs/audits/AUDIT_2026-05-18_DEPLOYMENT_READINESS.md` §7.

- [x] **#0k Default expiration on `ks_` API keys (S-M4)** — ADR-0009 wired
  end-to-end: `internal/service/apikey_service.go::computeEffectiveAPIKeyExpiry`
  defaults to 90 days, caps at 365 days, refuses past times. INSERT now
  writes `expires_at`. Middleware was already enforcing non-NULL expiry.
  Existing NULL rows grandfathered.
- [x] **#0l `MustGet` panic refactor (S-L1)** — 61 of 62 sites migrated
  to `getUserID(c) (uuid.UUID, bool)` helper in
  `internal/api/project_access.go`. Returns 401 + Abort on miss instead
  of panicking. Remaining reference is the helper's own doc comment.

The dead `internal/api/csrf.go` middleware was deleted (S-L2 — KeepSave
is bearer-token only, CSRF moot) and `lucide-react@^1.8.0` was verified
as the current stable line (S-L5 — `npm audit` clean).

---

## Closed (2026-06-09)

- [x] **#0e / #4 Promotion feature flag / kill switch** (the same item was
  listed twice — both entries closed). `KEEPSAVE_PROMOTIONS_ENABLED` env
  flag in `backend/internal/config/config.go` (default enabled; malformed
  value fails boot); `internal/api/promotion_gate.go` middleware returns
  503 `SERVICE_UNAVAILABLE` on `POST /promote` and
  `POST /promotions/:id/approve` only — reject/rollback/reads stay live
  per the ADR-0003 rollback plan. Tests: `promotion_gate_test.go`,
  `config_test.go::TestLoad_PromotionsEnabledFlag`,
  `PromotionWizard.test.tsx` (banner regression). Operator procedure:
  `docs/RUNBOOK.md` §8. Classified Type-2 per `docs/research/BACKLOG.md` §3.
- [x] **`key.dek_rotated` audit emission** (residual of the #0/#9 audit
  sweep — `keyrotation_service.go` was the last mutating service with no
  audit events). One row per project after `UpdateDEK` succeeds, details
  `{secrets_rotated, environments}`, via the nil-safe `emitAudit` helper;
  `RotateAllProjects` emits per-project rows. Handler now passes actor +
  IP. Tests: `TestRotateProjectKey_EmitsAudit`,
  `TestRotateAllProjects_EmitsAuditPerProject`. Taxonomy row updated in
  `docs/AUDIT_LOG_COVERAGE.md`.

Deliberate deferrals recorded with this close-out:

- **No authenticated admin toggle endpoint** for the kill switch: org
  roles exist in the DB but are not enforced by handlers, so any JWT user
  could flip it. Revisit once RBAC enforcement lands.
- **`promotion.blocked` audit event** for gated attempts: not in the
  canonical taxonomy, and taxonomy extension is ADR-0014's (Proposed,
  Type-1) job — proposed there as a candidate row. Blocked attempts are
  structured-logged (path, user, IP) in the meantime.

---

## Backlog (deferred from PR #54 deployment audit, 2026-05-20)

These items were intentionally **not** addressed by the BLOCKER + HIGH +
MEDIUM + LOW sweep on `claude/audit-deployment-plan-moSsk`. Listed here
so an operator coming in cold sees the explicit remaining surface.

### Deferred by design (audit + plan choice)

- **S-M3 — Full 132-cell negative-auth test matrix.** The Phase 1 sweep
  added ~42 cells covering the BLOCKER + HIGH attack surface
  (`internal/api/negative_auth_test.go`,
  `internal/service/negative_auth_test.go`, `cors_test.go`,
  `url_safety_test.go`). The remaining ~90 cells (per
  `tests/NEGATIVE_AUTH_PLAN.md`) were deferred per the user's
  plan-question-4 choice during Phase 0. Trigger to revisit: any new
  endpoint that handles a project ID, OR a customer security review
  asking for the matrix completion.
- **S-M6 — Historical audit-log tamper-evident deferral.** Superseded by the
  current persisted chain/audit transaction evidence above. The original audit
  itself routed this to Phase B. Phase A operators export the
  `audit_log` table nightly to an immutable bucket (GCS Object
  Lock / S3 Object Lock) — see `DEPLOYMENT_PLAN.md` PROD gate G16.
  Hash-chain / MAC inside the row is the Phase B mechanism; revisit
  when a customer SLA names "tamper-evident audit" as a requirement.
- **FOLLOWUPS #1 — AWS / GCP KMS adapters.** Deferred per ADR-0016 /
  user's plan-question-3 choice. Vault provider (already wired) is the
  UAT path. Trigger: production cloud is decided (GCP → wire GCP KMS;
  AWS → wire AWS KMS).

### Still tracked in this file's other sections

- **#0g CODEOWNERS for security-critical paths** (Phase A).
- **#2 Backup tamper-detection test** (Phase A, 60 days).
- **#3 DEK rotation API** (Phase A, 60 days).
- **#6 Phase 15 service unit tests** (Phase A, 60 days).
- **#7 Nonce-collision monitoring per DEK** (Phase A, 90 days).
- **#8 Seidr-runtime boot in E2E harness** (Phase A, 60 days).
- **#10 FIPS-mode evaluation** (Phase A decision).
- All **Phase B** items (per-environment DEK, JWT denylist, fine-grained
  scopes, three-of-N approval, HKDF subkey, ephemeral attested workload
  identity, lease-renewal grammar).

### ADRs still Proposed

- **ADR-0008** (RS256 JWKS rotation).
- **ADR-0014** (Audit log taxonomy extension).
- **ADR-0015** (`safego` helper and audit emission).

ADRs 0005, 0006, 0007, 0009, 0010, 0011, 0012, 0013, 0016 are Accepted
under sponsor authorization. Retroactive Security + Tech Lead sign-off
remains pending per CLAUDE.md §"Decision classes".

---

## Historical Phase A tracker (reconciled above)

Top-of-list = highest leverage. Order matters — anything blocking a 30-day action in `docs/ROLES_30_60_90.md` goes first.

### 0. Audit logging missing for Secret / Project / API key mutations *(P0)*
- **Status:** **OPEN — discovered during 30-day audit.** `secret_service.go`, `project_service.go`, `apikey_service.go` have no `auditRepo` and emit zero audit events on Create/Update/Delete. Handlers do not write audit rows either.
- **Why it matters:** "Repudiation" mitigation is currently absent for the most important state-mutating endpoints. A compromised account leaves no in-product trail. This is a hole in the feature, not a "future enhancement".
- **Owner:** Backend Engineer + Security Engineer (review).
- **Due:** 30 days (Phase A) — non-negotiable.
- **Related:** `docs/AUDIT_LOG_COVERAGE.md` (the spec), `docs/THREAT_MODEL.md` v1.2.0 "Findings new" §1.

### 0a. Error responses leak DB / crypto internals
- **Status:** **OPEN — discovered during 30-day audit.** Multiple handlers return `err.Error()` directly; `pgx`, `pq`, and `crypto/cipher` errors reach clients.
- **Why it matters:** Information-disclosure. Attacker enumeration is easier when internal error text is echoed.
- **Owner:** Backend Engineer.
- **Due:** 30 days (Phase A).
- **Related:** `docs/ERROR_HANDLING_STANDARD.md`.

### 0b. Embed widget accepts auth from any origin
- **Status:** **OPEN — discovered during 30-day audit.** `frontend/src/embed/auth.ts:21-26` has no `ev.origin` check; outbound `postMessage` uses target origin `'*'`.
- **Why it matters:** A malicious host page can inject a fake auth token — confused-deputy on widget requests.
- **Owner:** Frontend Engineer (allow-list endpoint requires Backend support).
- **Due:** 30 days (Phase A).
- **Related:** `docs/EMBED_ORIGIN_POLICY.md`.

### 0c. No handler-level negative-auth tests anywhere
- **Status:** **OPEN — discovered during 30-day audit.** Auth middleware exists but is not regression-tested. A middleware regression would land green.
- **Why it matters:** "Spoofing / Elevation" mitigations are unverified.
- **Owner:** QA + Backend Engineer.
- **Due:** 30 days (matrix fills); 60 days (CI presence-check gate).
- **Related:** `tests/NEGATIVE_AUTH_PLAN.md`.

### 0d. Approver-cannot-be-requester invariant unverified
- **Status:** ADR-0003 §Open Questions calls it out. Not yet verified whether enforced at DB or only service code.
- **Why it matters:** The multi-party-control linchpin for PROD promotions.
- **Owner:** Backend Engineer + Security Engineer.
- **Due:** 30 days.

### ~~0e. Promotion feature flag / kill switch~~ — **CLOSED (2026-06-09), see Closed section above**
- **Status:** No runtime flag exists to disable `/promote` and `/approve` without redeploy.
- **Why it matters:** ADR-0003 names this as step 1 of the rollback plan.
- **Owner:** Backend Engineer.
- **Due:** 30 days.

### 0f. CI workflow lacked an explicit `permissions:` block
- **Status:** **CLOSED THIS PR.** Top-level `permissions: contents: read` now set in `.github/workflows/ci.yml`. Per-job overrides documented in `docs/CI_PERMISSIONS.md`.

### 0g. CODEOWNERS and commit-message convention for security-critical paths
- **Status:** OPEN. The veto-list audit (`docs/VETO_LIST_AUDIT.md`) identifies the convention; CODEOWNERS file not yet added.
- **Owner:** Tech Lead.
- **Due:** 30 days.

### 0h. Dashboard storage of JWT — key name inconsistency
- **Status:** `frontend/src/pages/HelpPage.tsx` reads `localStorage('jwt')` while the rest of the app uses `localStorage('keepsave_token')`. Likely a bug; HelpPage's auth-bearing call probably returns null in production.
- **Owner:** Frontend Engineer.
- **Due:** 30 days (low-effort fix).

### 0i. Auto-hide timer on revealed secrets
- **Status:** OPEN in both widget and dashboard. No timer; secrets remain revealed indefinitely.
- **Owner:** Frontend Engineer + UX (interim Tech Lead).
- **Due:** 30 days.

### 0j. Destructive actions use `window.confirm` instead of typed confirmation
- **Status:** OPEN. `SecretsPanel.tsx:131`, `PromotionsList.tsx:87`, `ProjectAPIKeysPanel.tsx:97` use the browser native dialog.
- **Owner:** Frontend Engineer + UX (interim).
- **Due:** 30 days.

### ~~0k. Default expiration on `ks_` API keys (no immortal credentials)~~ — **CLOSED in Phase 3 (2026-05-19), see Closed section above**
- **Status:** **OPEN — discovered during competitor synthesis (Vault / SPIFFE / GitHub dossiers converge).** `backend/internal/api/validation.go:33-38` (`CreateAPIKeyRequest` has no `expires_at` field); `backend/internal/service/apikey_service.go:33-60` (`Create` takes no expiry arg); `backend/internal/repository/apikey_repo.go:33-36` (INSERT omits `expires_at`). Result: every `ks_` key minted is valid indefinitely until manual deletion. Middleware at `backend/internal/api/middleware.go:101-105` already honours `ExpiresAt` when non-NULL — only issuance is broken.
- **Why it matters:** A leaked agent / CI key has no time bound. GitHub mandates ≤366d on PATs; SPIFFE recommends ≤15min on JWT-SVID; CircleCI 2023 is the canonical incident shape. Indefinite credentials are below segment baseline.
- **Owner:** Backend Engineer + Security Engineer (review).
- **Due:** 30 days (Phase A). Pattern: GitHub fine-grained PAT mandatory expiration; default 90d, ceiling 365d, sentinel `9999-12-31` for opt-out audited per-key.
- **Related:** `docs/research/competitors/github.md` Candidate 3; `docs/research/competitors/spiffe.md` §5 row JWT-SVID; `docs/research/competitors/vault.md` Candidate 2.

### ~~0l. `c.MustGet("user_id").(uuid.UUID)` panic surface (58 sites) → `safego` + helper refactor~~ — **CLOSED in Phase 3 (2026-05-19), see Closed section above**
- **Status:** **OPEN — discovered during 2026-05-15 audit team sweep (`docs/audits/BACKEND_CRASH_RISKS.md` §Risk 11).** Pattern `c.MustGet("user_id").(uuid.UUID)` is repeated verbatim **58 times** across `backend/internal/api/handlers_*.go`. Gin's `MustGet` panics on missing key; bare type-assertion panics on type mismatch. Gin's global `gin.Recovery()` at `backend/internal/api/router.go:29` catches handler-thread panics today, but the pattern is a forward-looking footgun — the moment a future PR mounts any handler outside the `JWTAuthMiddleware` group, the handler panics on every request.
- **Why it matters:** Defense in depth. Also a prerequisite for ADR-0015 (per-use API-key audit emission) which needs the helper as its call point. The audit's BACKEND_CRASH_RISKS.md report names this as the single most valuable hardening pass alongside `defer recover()` on goroutines.
- **Owner:** Backend Engineer (single PR; pure refactor).
- **Due:** 60 days (Phase A → Phase B bridge).
- **Pattern:** new `getUserID(c *gin.Context) (uuid.UUID, bool)` helper that does `c.Get` + comma-ok type assertion + 401 on miss. Replace all 58 sites. Also introduce `safego.Launch(ctx, fn)` wrapper for the 9 production goroutines per the crash audit (ADR-0010 part C draft codifies this).
- **Related:** `docs/audits/BACKEND_CRASH_RISKS.md` §Risk 11; ADR-0010 (proposed) part C; ADR-0015 (proposed) — this FU is its prerequisite.

### 1. AWS / GCP KMS adapters wired into `main.go`
- **Status:** Code exists (`kms_aws.go`, `kms_gcp.go` in `backend/internal/crypto/keyprovider/`); blocked on `go mod tidy` to add `aws-sdk-go-v2/service/kms` and `cloud.google.com/go/kms/apiv1` to `go.sum`.
- **Why it matters:** ADR-0004 calls `EnvProvider` development-only; production deployments need KMS. Without this, the runbook tells customers "use a KMS" but the binary doesn't support one yet.
- **Owner:** DevOps + Backend Engineer (pair).
- **Due:** 30 days (Phase A).
- **Related:** ADR-0004 §Open Questions.

### 2. Backup tamper-detection test
- **Status, 2026-10-02:** Local encrypted recovery tamper/wrong-key tests and external isolated drill passed; production acceptance pending. The original missing-test description is historical.
- **Why it matters:** Formalizes the AEAD-auth guarantee in ADR-0001. Today, the guarantee is in the algorithm; the test proves we've wired it correctly.
- **Owner:** QA / Test Engineer.
- **Due:** 60 days (Phase A).
- **Related:** ADR-0001, `docs/PENTEST_CHECKLIST.md`.

### 3. DEK rotation API
- **Status, 2026-10-02:** Implemented and locally exercised through the PostgreSQL journal, retaining history/promotion keys. The earlier no-code observation is superseded; independent release review/operations remain pending.
- **Why it matters:** Without DEK rotation, a leaked project DEK has no in-product mitigation — only project re-creation. That's an unacceptable posture for a production secrets product.
- **Owner:** Backend Engineer.
- **Due:** 60 days (Phase A).
- **Related:** ADR-0004 §Open Questions; ROLES_30_60_90 §3 "Backend 90d".

### ~~4. Promotion feature flag / kill switch~~ — **CLOSED (2026-06-09), duplicate of #0e, see Closed section above**
- **Status:** No runtime flag to disable `/promote` and `/approve`.
- **Why it matters:** ADR-0003 names this as the first step in the rollback plan; today it requires a code change + deploy, which is the wrong shape for an incident.
- **Owner:** Backend Engineer.
- **Due:** 30 days (Phase A).
- **Related:** ADR-0003 §Open Questions.

### 5. Approver-cannot-be-requester invariant
- **Status, 2026-10-02:** Service and DB protections exist; current local tests also cover exact artifact/current-authority and stale request refusal. The earlier uncertainty is historical.
- **Why it matters:** A single-account compromise would otherwise let the attacker request *and* approve a PROD promotion. This is the multi-party-control linchpin.
- **Owner:** Backend Engineer + Security Engineer (review).
- **Due:** 30 days (Phase A).
- **Related:** ADR-0003 §Open Questions.

### 6. Phase 15 service unit tests (drift, anomaly, usage-analytics, recommendation, nlp-query)
- **Status:** Feature-complete code; tests missing. Writing them needs a SQLite test harness that doesn't exist in the repo yet.
- **Why it matters:** These services are part of the dashboard. Untested code that ships is a bug factory.
- **Owner:** Backend Engineer.
- **Due:** 60 days (Phase A) — build SQLite test harness first (30 days), then tests.
- **Related:** ROLES_30_60_90 §3 "Backend 60d".

### 7. Nonce-collision monitoring per DEK
- **Status, 2026-12-27:** [Local implementation for review](design/2026-12-27-workload-safety/README.md). PostgreSQL migration 034 guards retained revision nonces and counts committed non-delete revisions per stored key ID. The owner panel warns at 2^28 for the active data key. This does not measure discarded attempts, pre-enrollment operations or other installations. Production migration, monitoring and custody acceptance are open.
- **Why it matters:** We are nowhere near 2^32 today, but "nowhere near" without measurement is wishful thinking. Add a counter and an alert at 2^28.
- **Owner:** Backend Engineer.
- **Due:** End of Phase A (90 days).
- **Related:** ADR-0001 §Open Questions.

### 8. Seidr-runtime boot in E2E harness
- **Status:** Tester mimics `KeepSaveSecretProvider.Get` HTTP contract; needs real Seidr container image published to a registry.
- **Why it matters:** Mimicked contracts drift from real ones. The mimic catches obvious regressions but won't catch protocol-level changes.
- **Owner:** DevOps (image publishing) + QA (harness).
- **Due:** 60 days (Phase A).
- **Related:** `tests/e2e/seidr/`.

### 9. Audit-log assertion coverage gaps
- **Status:** Spotty — many secret-mutating handlers don't have a test asserting the audit row exists.
- **Why it matters:** Audit log is the feature. If we ever ship a handler that mutates without auditing, we won't know until a customer notices.
- **Owner:** Backend Engineer.
- **Due:** 30 days (Phase A).
- **Related:** ROLES_30_60_90 §3 "Backend 30d".

### 10. FIPS-mode evaluation
- **Status:** Open question — do any current/near-term customers require FIPS validation?
- **Why it matters:** If yes, ADR-0001 needs revisiting. If no, we ignore until the question changes.
- **Owner:** PM (interim Tech Lead).
- **Due:** 30 days (decision, not implementation).
- **Related:** ADR-0001 §Open Questions.

---

### Go SDK standalone module and published distribution *(P3)*
- **Status:** **Local packaging resolved, 2026-10-02; published distribution pending.** `sdks/go/go.mod` now declares `github.com/santapong/KeepSave/sdks/go` and a dedicated SDK CI test job exists. The August11 missing-module observation is historical. No new published version/tag or remote `go get` exercise has occurred.
- **Why it matters:** the Node and Python SDKs are installable packages; Go consumers get a worse story than the docs imply. It also means the SDK is not versioned or dependency-checked independently.
- **Remaining:** review/test the local module, then use the authorized release workflow to publish a module version and verify remote resolution. Local source changes are not publishing authority.
- **Owner:** Backend Engineer.
- **Due:** next minor release.
- **Related:** [`docs/INTEGRATIONS.md`](INTEGRATIONS.md) carries the caveat until this is closed.

---

## Historical Phase B tracker (reconciled above)

Captured here so they're not lost, **not** to be worked on until Phase B starts. If something on this list becomes urgent, it gets promoted to Phase A with a written reason and an explicit trade (something else gets pushed down).

- **Per-environment DEK** (Option C in ADR-0004). Reconsider once we have a customer or compliance requirement.
- **JWT revocation:** implemented tracked human sessions plus legacy agent denylist/issuance; production cutover remains gated. Do not treat the original Phase B deferral as current.
- **Fine-grained API-key scopes:** project/environment/key/parent narrowing is implemented; preserve compatibility semantics and the current acceptance matrix.
- **Three-of-N approval for PROD** (ADR-0003). Build if regulatory pressure or a customer commitment forces it.
- **Subkey derivation (HKDF) for auxiliary purposes** (audit-log MAC, etc.; ADR-0004). Only with a new ADR.
- **Workload identity:** API-key expiry and short-lived vault leases/tokens are implemented; the original immortal-key description is historical. Tenant-bound runner enrollment and broker grants exist in the local candidate; separate-host/provider qualification remains pending. SPIFFE/remote device attestation is deferred; a broker grant is distinct from a vault lease/token.
- **Lease-renewal grammar for `SecretLease`** (`backend/internal/models/models.go:367-377`). Today `SecretLease` has `ExpiresAt` + `Revoked` but no renewal endpoint; long-running agents must re-issue and lose audit-trail continuity across a single session. **Trigger:** first customer agent runs longer than current lease max-TTL, OR first complaint about lease-ID churn fragmenting audit search. Pattern source: HashiCorp Vault lease-renewal grammar — see `docs/research/competitors/vault.md` Candidate 5. Owner: Backend Engineer (when trigger fires).

---

## Process notes

- **Adding an item:** open a PR that adds a numbered entry under "Open — Phase A" (or Phase B). Include an owner and a due date. PR is reviewed by the named owner — if they refuse, the item goes back to its proposer or is killed.
- **Closing an item:** move it under the "Closed" section with a one-line description of the artifact that closes it (commit SHA, file path, or PR number). Don't delete — historical follow-ups are useful in post-mortems.
- **Slipping a due date:** allowed *once*, with a written reason here. Second slip triggers a re-plan of that role's 30/60/90.

Historical audit reports keep their original dates and conclusions. Record new acceptance and review evidence in new dated receipts; do not restamp an old audit as if it were rerun.
