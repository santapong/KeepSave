# Workload safety · implementation RFC and acceptance record

27 December 2026 · Base `a8d78c6` on the reviewed Rust branch, including integration `4115de3`. This is a local implementation for review. No production data, live credentials, external messages, deployment, tag or integration change.

## Decision and dependencies

The owner chose the five field-review priorities. The product test is whether the TenderB2B importer can get two permitted inputs in Alpha, recover from an invalid token, surface a workload error and lose access after revocation. The earlier browser failed at the empty Radix option and required direct provisioning. Python replaced a competing update and a saved provider token worked after the vault key was revoked.

The reversible application work is Type 2. Retain the existing algorithm, key hierarchy, key scope grammar, revision semantics, deletion history and audit contract under ADRs 0001, 0004, 0009, 0018, 0019, 0022 and 0024. Address FOLLOWUPS 7 with journal usage monitoring. Any replacement scheme, breaking schema format or live rotation is a separate Type 1 decision. The Tech Lead and Security Engineer own independent review and release acceptance. The operator owns recovery.

1. Build one project key form with an explicit environment and lifetime. Submit only the reviewed grant. Show future wildcard access and the legacy write/delete implication. A simple selector repair alone cannot create the tested limited key.
2. The Applications settings route previously submitted an empty project ID. Direct it to the project flow. Apply the existing ADR-0022 action checks to account-wide routes that have no secret or environment to match. Require an unqualified action without an environment there. Preserve human login and legacy bare actions. This closes an unintended path outside a narrow grant and may require an application client to switch to a human session.
3. Keep preview and key status in Go, beside issuance and revocation. Use current owner authorization and query names without secret values. Browser filtering of the value list would unnecessarily open every secret. Do not add a second policy engine or route Rust requests through Go.
4. Add an optional positive expected revision in the Python SDK. Preserve callers that omit it. Prevent automatic write replay after timeout or transient server error. Make local cache and downstream rotation separate operator decisions.
5. Let a live workload report a closed status category for its own key. No arbitrary URL probing, external credentials, request bodies in audit, or unbounded history table. The dashboard shows a timestamped self-report and distinguishes no report from success. The established PostgreSQL journal profile owns durable status and per-key encryption monitoring.
6. Tighten the implementation of the existing envelope. Retain every valid legacy record. Refuse malformed key lengths. Enforce uniqueness for committed revision nonces per stored data-key identity. Report usage at the project threshold of 2^28. Historical copies or failed attempts outside the journal cannot be inferred. No automatic key rotation.

## Execution and checks

One implementation worktree, independent review of the final diff, one heavy phase at a time. Budget two CPU equivalents, 4 GiB, 512 tasks, 20 minutes per build/test phase and 10 GiB temporary space. Use isolated PostgreSQL and loopback, a visible throwaway browser profile, synthetic credentials and bounded, redacted output.

- Exercise scope builder, preview without value read, name and prefix filters, explicit broad access, expiry, cancellation, double submit, dismissal, revoke and state reset. Verify through the production build.
- Test stale guarded saves, pre-existing value-only calls, ambiguous writes, denial, cache invalidation and offboarding. Verify the workload’s view independently from its provider.
- Test invalid and cross-owner preview, rejected status writes, audit/outbox rollback, reporting limits, stored-field whitelist and stale authority after waits. Recheck real SQL against the Go migrations.
- Check existing Go and Rust compatibility, journal nonce uniqueness, usage threshold, deletion, rotation, backup/recovery and asymmetric failure paths. Run project regression, frontend type/lint/build, Robot and functional interop.
- Release remains separate. Keep committed history, keys and receipts. Route changes back only to a compatible binary. Keep new additive records and constraints in place. Investigate migration errors before enabling writers. No destructive down-migration.


## Try the guided connection

Use a disposable project and the same-origin gateway for the dashboard. Sign in as the owner. Put `IMPORT_FEED_URL` and `IMPORT_FEED_TOKEN` in Alpha with synthetic values. Include a separate `ALERT_WEBHOOK` to check the permission boundary. Never copy live credentials into a demo.

1. Under **API Keys** select **Create API Key**. Name the workload and leave the Alpha, 24-hour and read defaults. Use one exact name per line, or choose **Name prefix** and enter `IMPORT_`.
2. **Preview access** shows only matching names and their environments, up to 100. A prefix grants future matches too. All-environment access is explicit and the client omits the environment field on the wire. Write includes delete under ADR-0022. The guided form excludes the reserved legacy promote scope.
3. On **Application settings**, choose the project and open the same form. Existing grants show a separate account-access label where applicable. Environment-limited or name-qualified keys no longer authorize the application directory or account-wide agent activity. A bare read with no environment restriction also permits the account-wide activity summary. Unrestricted application actions use the same read, write and delete vocabulary. Prefer a human session for account-wide activity. The application directory itself needs its own storage profile.
4. Review the result and create once. A response that differs from the reviewed scope, project, name, environment or expiry is withheld. On an uncertain outcome, refresh and revoke any unintended key. Never repeat a request just because its response was interrupted.
5. Store the key privately. The owner can copy it from this one-time panel. Hiding the page, leaving the project, pressing Done or reaching one minute clears the display. The app cannot recall clipboard or runtime copies.
6. Use a dedicated client for the workload and a trusted origin. The sample assumes a private bootstrap store supplies `runtime_key` and that the operator provides `vault_origin` and `project_id`. The local Rust-only listener does not own the control endpoints.

```python
from keepsave import KeepSaveClient

job = KeepSaveClient(vault_origin, api_key=runtime_key, timeout=5, max_retries=0, cache_ttl=0)
names = ["IMPORT_FEED_URL", "IMPORT_FEED_TOKEN"]
batch = job.batch_get_secrets(project_id, "alpha", names)
if batch["missing_keys"]:
    raise RuntimeError("Required inputs are unavailable")
values = {row["key"]: row["value"] for row in batch["secrets"]}
```

Check the provider origin against independent deployment policy before sending a token. Only after the job runs, report the actual outcome separately. Reporting is optional. No endpoint in this feature initiates a provider call.

| Interface | Authority and contract |
| --- | --- |
| `POST /api/v1/api-keys/preview` | Tracked project owner. Supply project ID, explicitly selected scopes, optional Alpha/UAT/prod environment in lowercase. The guided grammar permits exact names, one trailing star after a nonempty prefix, and explicit unqualified actions. The preview is a snapshot. It neither freezes membership nor issues a key. |
| `GET /api/v1/projects/{id}/key-safety` | Current grant manager. Retrieves the active data key’s committed count and the latest per-key reports. PostgreSQL owns the monitoring tables. Legacy profiles expose availability explicitly. |
| `POST /api/v1/projects/{id}/workload-health` | Current project read key issued by the authorized owner. Submit only `{"status":"success"}` or another supported category. One report per key per 30 seconds, at most 128 bytes, server timestamp. HTTP 204 means recorded. HTTP 429 requests a pause. Rejected reports do not create an event or job. |

`job.report_workload_health(project_id, "provider_rejected")` records a provider refusal. Other categories are `success`, `provider_unavailable` and `vault_denied`. A read key can report a denied operation only if it is still itself valid and authorized to report. A revoked or expired key cannot report its own failure. Treat missing reports as unknown and handle reporting failures separately from the job outcome. Never pass raw errors, provider URLs or token values to reporting.

**Editing.** Use a separately authorized editor. Call `editor.update_secret(project_id, secret_id, new_value, expected_revision=observed_revision)`. On 409, reload and compare. Do not use an automatically incremented revision. Omitting the optional keyword preserves unconditional writes for legacy callers. GETs may retry. Mutations and POST batches do not. The SDK refuses redirects. Configure its canonical trusted origin directly.

**Offboarding.** Revoke the API key by name, verify a fresh read is denied, quiesce the consumer, call `job.clear_cache()` and dispose of any copied values. A late response cannot repopulate the cleared list cache. An already admitted call can still finish. Retire the provider credential at its source and verify the retired token fails and its replacement works. Review human sessions separately. The project encryption rotation button only re-encrypts stored data.

## Upgrade and rollback

These are operator review steps. This change does not authorize a live migration or rotation.

1. Retain an independent, verified recovery bundle and wrapping material. Rehearse recovery to an isolated target first. Drain Go and Rust writers before applying the migration. PostgreSQL builds the unique index transactionally. It can block writes and needs temporary index space.
2. Check legacy journal shape and duplicate groups on an authorized isolated copy. The following queries return aggregate counts only. A nonzero result needs investigation before switching writers. Preserve all original ciphertext, keys and audit records. Never remove conflicting revisions to force an upgrade.

```sql
SELECT count(*) AS conflicting_groups FROM (
  SELECT key_id, nonce FROM vault_revisions
  WHERE octet_length(nonce) = 12 GROUP BY key_id, nonce HAVING count(*) > 1
) AS conflicts;

SELECT count(*) AS malformed_keys FROM vault_keys
WHERE octet_length(encrypted_key) <> 48 OR octet_length(nonce) <> 12;

SELECT count(*) AS malformed_revisions FROM vault_revisions
WHERE (operation <> 'delete' AND (octet_length(nonce) <> 12 OR octet_length(encrypted_value) < 16))
   OR (operation = 'delete' AND (octet_length(nonce) <> 0 OR octet_length(encrypted_value) <> 0));
```

3. Go owns migration 034. It seeds per-key counters from retained non-delete revisions. A database trigger counts subsequent Go and Rust inserts in the same transaction. The index rejects another journal seal with the same stored key ID and 12-byte nonce. An existing conflict aborts the migration. Readiness requires the index and enabled counter for a Rust writer. Verify the installed role permissions and both services' readiness.
4. Check a synthetic read, guarded write, rotation, historical read, grant revocation, chain restart and encrypted backup on the target. A DTO, build or feature switch does not establish real provider acceptance.
5. Keep the forward schema and retained keys. If a routing failure occurs, drain affected operations, determine the outcome of pending mutations and use the last compatible API with verified reads. Disable the new UI and workload reporting before reverting control handlers. Do not erase history or roll back to an incompatible pre-journal writer.

The envelope remains AES-256-GCM with random 96-bit nonces and existing wrapped project keys. Go rejects non-32-byte data keys and clears temporary key material where possible. Rust drops the unwrapped key buffer after initializing the cipher. Managed runtimes and authorized responses can still hold copies. [Go's GCM documentation](https://pkg.go.dev/crypto/cipher#NewGCMWithRandomNonce) and [NIST SP 800-38D](https://csrc.nist.gov/pubs/sp/800/38/d/final) inform the existing protocol. The 2^28 warning is KeepSave's own operational threshold. Counts are local to a stored key identity, exclude failed attempts and do not cover every prior installation or pre-enrollment seal. A warning is not an automatic rotation or an all-time cryptographic limit.

## Local acceptance record · 27 December 2026

This record applies to the implementation submitted with this document. Verification used isolated synthetic data and real application processes. No live cutover was attempted.

| Check | Result |
| --- | --- |
| Production-built React dashboard | The original key-creation exception reproduced before the change. The new flow issued one reviewed Alpha prefix grant from Application Settings through the project panel. The preview exposed two names. A real Rust batch returned those two inputs, concealed the other name and denied prod. Go accepted one job status and one audited revocation. A fresh read returned 401. |
| User interface | 210 tests passed, lint, type-check, dashboard build, widget build and six proxy checks passed. The visible browser exercise covered desktop, a narrow phone viewport and the light preview. A separate operator rotation left the workload grant usable and refreshed the displayed count. |
| SDKs | Ten Python checks passed, including a pending list response, an uncertain write, stale-revision handling and redirect refusal. Three Node checks and the Go SDK race tests passed. |
| Rust | Formatting, Clippy with warnings denied, 16 unit tests and two cross-language encryption checks passed. The optimized server and Go peer were built from the same working source. |
| Go and PostgreSQL | Vet, formatting, module verification and race tests passed for 27 packages with tests. All ten PostgreSQL platform packages passed. Crypto and auth coverage were 93.0% and 92.3%. The operator, worker and vault commands built successfully. |
| Robot Framework | 106 cases passed separately in Asia/Bangkok and UTC. Four new workload cases cover scoped reads, Python conflict protection, key-bound reporting and storage rotation. Writer checks exercise missing or disabled journal protections. |
| Compatibility | A disposable copy created by a8d78c6 retained all five prior journal records byte-for-byte for ciphertext and nonce. Four non-delete records were counted. The old bundle verified and previewed. Both runtimes opened prior revisions and preserved the deleted entry. A new Rust write was readable at Go restart. A separate conflict probe rolled back without retaining partial schema changes. |

**Test recovery.** The first migration probe used the wrong backup request shape. Replaying the dashboard’s actual bundle shape passed. The lock-wait test switched from a transaction-start statistics view to live lock observation and now asserts the denial reason. The Go suite used the project’s test-only example host mapping in its own loopback namespace. PostgreSQL needed a larger disposable data volume and serial package execution within the stated overall budget. The 40-writer audit test and fresh database CLI test passed independently after the full run. The baseline fixture does not install the optional application-directory tables. The settings handoff, restricted-key denials and human route admission were checked separately from directory persistence.

**Review.** Three read-only reviewers covered authority, client state and custody. Their follow-ups led to explicit post-lock expiry checks, a cache invalidation barrier, one-time display and response validation, readiness and backup checks, and an independent refresh of key usage after rotation. No agent supplied a human signature. Remote CI, staging rollback, live TLS and wrapping-key custody, and installation recovery remain operator and reviewer responsibilities.
