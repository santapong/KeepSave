# KeepSave 0.1.0 · workload safety candidate

27 December 2026 · Internal vault review on `feat/workload-safety`. Identify the untagged candidate by commit and archive checksum.

## Change and acceptance record

The product owner requested a modern interface, a tested candidate and branch publication for review. The last workload baseline is `81fd349`, following the [Rust write candidate](rust-secret-writes-0.1.0.md). The shared version stays 0.1.0. The implementation is a contained Type 2 change. Existing authentication, scope, encryption, approval and operator boundaries remain in force.

- **Returning users** need to find a project and connect a workload quickly. Show real project metadata, search, environment context and direct links. Preserve the first-use guide. Keep the gold horizon artwork and both themes. A layout change must not add reads of secret values.
- **Operators** need clear permission, reveal and expiry states. Show the matching grant next to the controls. Test cancellation, stale results, masked values and mobile operation in a built browser.
- **Application owners** need a real service directory on PostgreSQL. The old flat installation schema was skipped by the versioned migration runner. Restoring the two owner-scoped tables without checked mutations would allow unsafe or unaudited writes. Use an additive migration and apply ownership, input limits and atomic receipt checks before activating this existing surface. Preserve links to Settings even after a failed load.
- **Release engineering** owns the Linux build and clean extraction test. QA compares Go and Rust through Robot Framework on disposable PostgreSQL, tests the shipped Python SDK and dashboard, and verifies the exact branch revision after publication. The Security Engineer and Tech Lead own human review. The operator owns a staging rollback and installation-specific recovery proof.

One heavy phase at a time, up to two CPU equivalents, 4 GiB, 512 tasks, 20 minutes per phase and 10 GiB temporary storage. Reviewers work in separate scopes. No live credentials, production traffic, repository merge, public release, registry publication or tag are part of this candidate.

## What reviewers can try

1. Open **Projects** and switch between cards and the list. Filter by name or description. Use **API keys** on a project card to go straight to its grants. No secret value read should accompany this navigation.
2. In a synthetic project, add two Alpha secrets matching `IMPORT_*` and a third unrelated name. Issue a 24-hour read key from **API Keys**. Review matched names and expiry. Test two permitted names, a hidden name and an environment denial. A valid key can report its own outcome. A report is a workload claim, never a live provider test.
3. Reveal one synthetic value, filter to another row and check that every visible value is masked. Cancel an edit. Reopen it and verify the draft is blank. A stale save or delete returns 409 when the caller supplies the observed revision. To save programmatically, use the Python SDK's `expected_revision` keyword. Legacy callers that omit it still request an unconditional update.
4. Under **Project actions**, review the plaintext export warning and cancel it. Storage-key rotation preserves grant access and historical values. API-key revocation denies new reads. Retire provider-side credentials separately. Read the [offboarding and encryption notes](../design/2026-12-27-workload-safety/README.md).
5. Open **Applications** with two synthetic accounts. Create, edit, favorite and delete a private service link. Only the owning account should see it. Use an HTTP(S) URL with no credentials, query or fragment. The icon is short local text or emoji. The application directory stores metadata, never a secret. Application links open only when explicitly selected. No uptime claim is inferred from a saved link.

**Compatibility.** A project API key restricted by name or environment cannot act on the account-wide application directory or activity summary. The matching unrestricted bare action, without an environment restriction, retains its existing account-wide use. Account and provider tokens remain distinct. Review older integrations for this boundary before switching clients.

## Candidate contents

The Linux x86-64 archive contains the Go control API and local Rust server, the Go worker, recovery and operator commands, dashboard assets, widget builds, Rust SQL grant definitions and Python SDK 2.1.0 source and wheel. The Python import now agrees with the existing package metadata. Nothing was published to a package index. The Rust lockfile replaces withdrawn Serde and pin-project-lite versions. The build manifest identifies the exact source and platform, and the dependency inventory covers the three builds. Verify the archive digest separately, then run `sha256sum --check SHA256SUMS` inside the extracted directory.

Serve the frontend as a single-page app with a trusted same-origin gateway. Direct only explicitly enabled Rust operations to the loopback API. The [Rust deployment notes](../../backend-rust/README.md) list the exact opt-ins and database roles. Go still owns sign-in, issuing keys, reports, applications, rotation, restore and migrations. The packaged static dashboard does not include Vite’s development proxy. A failed write must never be replayed blindly. Run the binaries on an isolated test host from an empty private working directory. A local `migrations/` directory can override the embedded migration set. No credentials, runtime configuration or database are bundled.

## Installation and recovery checks

- Before migrating, drain writers. Preserve an independently verified recovery bundle, database backup and wrapping material. Follow the [034 preflight and rollback procedure](../design/2026-12-27-workload-safety/README.md#upgrade-and-rollback). Conflicting history must stop an upgrade without modifying past records. Do not delete or rewrite history to force enrollment.
- PostgreSQL 035 installs the previously omitted directory and favorites tables. Existing compatible legacy tables and IDs are retained. A composite owner constraint protects new favorites and joins filter historical mismatches. The constraint is deliberately not validated against historic rows during this upgrade. Review incompatible schemas and existing mismatches privately before operator validation. Invalid legacy URLs and icons are suppressed on display without deleting stored data. SQLite and MySQL have no new directory migration.
- After migration, check each active route, the active data-key count, an authorized and denied read, a guarded edit, the audit chain, the outbox, a real backup and a fresh isolated restore. Go readiness alone checks connectivity. Rust checks the nonce index and counting trigger at startup and readiness when its writer is enabled. Drain an unready endpoint.
- For route rollback, stop routing new writes, drain the writer and resolve uncertain results using retained history and audit. Verify current and historical values through the matched Go service before resuming. Keep the forward schema, counts, directory data, keys, audit chain and pending jobs. Do not revert the dashboard or API separately to an earlier incompatible release.

## Remaining release decisions

| Owner | Evidence still required before a production decision |
| --- | --- |
| Tech Lead and Security Engineer | Human review of this revision, compatibility boundaries, enrollment, controls, secrets handling and failure paths. Team source reviews cannot supply these signatures. |
| Maintainer and QA | Review branch against `develop`. Require integration CI on the submitted commit. A feature-branch push does not run the repository’s pull-request workflows. Recheck after every change. |
| Staging operator | Rehearse upgrade, in-flight write reconciliation, rollback, TLS, key-provider custody, backup verification and isolated restoration with the target installation’s own controls. |
| Product owner | Run the scoped onboarding pilot and review actual user outcomes. Local synthetic trials do not measure customer adoption. |

Social providers, live mail, external tool brokerage, enrolled runners and production capacity are outside this internal vault acceptance. See the [separate platform gates](../validation/2026-10-02-harness-neutral-platform/ACCEPTANCE.md#release-gates). No source review, dependency report or local browser trial substitutes for those checks.

## Repeat the packaged checks

On an unprivileged Linux host, verify the supplied outer SHA-256 before unpacking into a fresh private directory. Use the matching trusted checkout, PostgreSQL 16, Python with pip and Robot Framework 7.4.2, a systemd user session and unprivileged network namespaces. The [verification script](../../scripts/test-workload-candidate.sh) makes its own local database, sets process limits and refuses source or inner-checksum drift. It does not need login credentials or a running service.

```bash
export PG_BIN=/usr/lib/postgresql/16/bin
bash /path/to/KeepSave/scripts/test-workload-candidate.sh /path/to/extracted-candidate
```

The default suite exercises all six workload scenarios. For the full run, build the synthetic Go peer as described in [the Rust verification guide](../../backend-rust/README.md#check-encryption-compatibility-before-value-reads), export its absolute path as `KEEPSAVE_GO_CRYPTO_REFERENCE`, and run the same command once with `KEEPSAVE_PARITY_TIMEZONE=Asia/Bangkok` and once with `KEEPSAVE_PARITY_TIMEZONE=UTC`. The test-only peer stays outside the release archive. The script installs the supplied Python wheel into a temporary directory without a registry lookup and checks the SDK version and entry points. Each invocation prints its private results directory. Keep reports local and inspect them before sharing.

## Draft PR 119 · follow-up record

The owner authorized corrections on `feat/workload-safety` only. The reference RC1 archive remains tied to `af6c708`. Later commits require their own evidence. The pull request stays in draft for owner review.

This Type 2 change addresses CI reliability and the decorative black hole. The earlier CodeQL action failed on generated PR ranges in both languages, and the old Go analyzer logged internal errors. Keep every existing scan and restore analysis with compatible pinned tools. Check both successful analysis and refusal of incomplete reports. Run the public landing build separately from the application and widget builds.

The visual treatment uses local assets and bounded animation. Preserve the static public build boundary, user motion preference, readable controls and a working form under rendering failures. Test keyboard operation, reduced motion, high density displays, partial initialization, page visibility, context loss and cleanup. Testers use synthetic data and an isolated browser. Release engineering verifies the final PR head and CI results. Security and engineering review, staging rollback, operator custody and recovery still belong to their human owners.

The fresh gosec baseline also identified inherited findings. The scoped response hardens the optional HTTP-to-HTTPS listener, retry duration handling and public-key serialization, and keeps audit verification compatible with existing records. Use the configured application origin for redirects or leave the native redirect off at the edge. No migration of keys, ciphertext, signatures or audit history accompanies this correction. Check the packaged deployment path with existing Go and Rust compatibility fixtures. The bundled CLI and readiness command require a direct API address and refuse redirects. Use HTTPS for remote connections. External connector qualification remains separate review work.

### What changes for reviewers

- **Public site and sign-in.** The gold shield and orbit are decorative. No vault data drives them. The local poster remains usable without the image or graphics context. Signup needs an explicit play action for WebGL on each visit. The static public build stays independent of login, has no remote font stylesheet and retains its no-connection policy.
- **Rust verification.** The Go and dashboard containers do not include the Rust dependency graph. A separate lockfile check found [CVE-2026-25537](https://github.com/Keats/jsonwebtoken/security/advisories/GHSA-h395-gr6q-cpjc) in the earlier decoder. RC2 uses `jsonwebtoken` 10.4.0 and a local AWS-LC build for session signature verification. Check the [native build requirements](../../backend-rust/README.md#building-the-session-verifier) and retain the original algorithm, validity, session and revocation rules. This is separate from encryption of stored values. If the new verifier fails, drain traffic and restore the corresponding compatible Go routes. Do not restore the affected Rust decoder.
- **Sessions.** Password requests go directly to the configured API. Login expects 200 and signup expects 201. Both require a complete session response. A response from a form you have left cannot install a session or disable the form after navigating back. The account label reloads from the current tab's session, and the app removes the old browser-wide profile cache. If a browser denies access to tab storage, the current page keeps a new token only in memory. Reloading then requires signing in again. If you leave signup during a request, the server might already have created your account. Try signing in before resubmitting.
- **Audit and startup.** A mismatched audit head now blocks pruning, including a no-op retention pass. Preserve the rows and the head for operator review. There is no automatic repair or history rewrite on verification failure. Native TLS requires both certificate files. Native port 80 redirects require an exact HTTPS `KEEPSAVE_APPLICATION_ORIGIN` and a free port. Leave native redirects off when Caddy or ingress handles them.
- **Command-line compatibility.** The CLI in the backend image requires HTTPS except for localhost and loopback addresses. It refuses redirects and caps ordinary requests at 60 seconds and 64 MiB of response data. Use the direct address, optionally with a plain reverse-proxy path prefix. Project IDs are single path segments. The CLI query accepts Alpha, UAT and Production as `alpha`, `uat` and `prod`. The CLI chooses the scoped key first for `pull` and `run`. It never retries a denial with another credential. Use a human session for projects, import, export, promotion and readiness checks. The child process of `keepsave run` no longer inherits `KEEPSAVE_TOKEN` or `KEEPSAVE_API_KEY` from the caller. A deliberately named project entry can still supply a scoped value. Run trusted commands only.
- **CLI login.** A bare login no longer echoes the password or prints shell instructions containing a live token. In a private shell with tracing and transcript capture off, use `KEEPSAVE_TOKEN="$(keepsave login --print-token)"` and export the variable only after successful authentication. The token goes to nonterminal stdout once. Never print, log or commit the result. Clear it after use. The CLI uses the existing Go module graph's `golang.org/x/term` version for protected terminal input.

### Self-hosted gateway checks

The image defaults to the Compose service `api:8080`. Helm mounts a read-only NGINX include that targets the release's backend Service. Use matching frontend and backend images from the reviewed source, overriding example image tags. The chart's default ingress path routes API calls through the same frontend proxy, including local denials for runner enrollment and metrics. Scrape metrics through an authorized private backend route. Review any installation-specific direct backend ingress rules separately. No new public listener, Service port or network policy permission was added.

When enabling native backend TLS, supply simple `backend.tls.certFile` and `keyFile` names and the existing server TLS Secret. Set `backend.tls.trustedCAConfigMap` to a ConfigMap with the public issuing CA in `ca.crt`. The backend certificate must cover `<release>-backend.<namespace>.svc`. The frontend verifies the certificate and hostname. Roll the frontend pods after a trust bundle change. If native redirects are explicitly enabled, set `backend.tls.applicationOrigin`. The chart only routes the backend's main port. The optional native port 80 listener is not published.

Run `bash scripts/test-helm-routing.sh <locally-built-frontend-image>` with Helm 3, Docker and a system public CA bundle. It renders the chart offline, rejects incomplete settings, checks the Compose, HTTP and TLS NGINX configurations and verifies the internal routes return 404 over container loopback without publishing a port. DNS, certificate custody, ingress policy, rollback and restore still require separate staging evidence. Roll back the chart and its companion image together.
