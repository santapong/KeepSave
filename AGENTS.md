# KeepSave agent instructions

KeepSave is an internal vault for project credentials and environment configuration. Start with [README.md](README.md), [the secret source guide](docs/SECRET_SOURCES.md), and [the current acceptance ledger](docs/validation/2026-10-02-harness-neutral-platform/ACCEPTANCE.md).

## Product scope

- Prioritize projects and workspaces, scoped API and SDK access, revision history, rotation, encrypted recovery, and auditable secret delivery to authorized workloads.
- Keep the core profile focused on the vault. Legacy MCP Hub, experimental AI, plugins, webhook automation, and enterprise extensions are outside this profile. Delegated MCP and isolated tools have separate opt-in capability gates.
- Use the existing scoped API for integration work. Give each workload the minimum project, environment, and key scope it requires. Expose key references, versions, and job status to agents when those are sufficient.

## Secret custody

- Use synthetic credentials for development, tests, logs, and examples. Keep live values and wrapping material in the installation's private secret store.
- Preserve current authorization checks, audit events, ciphertext compatibility, and encrypted recovery when changing the vault. Read [the threat model](docs/THREAT_MODEL.md), [roles](docs/ROLES.md), and [the development lifecycle](docs/ADLC.md) for changes to auth, cryptography, promotion, or recovery.
- Use a trusted direct HTTPS origin for production Vault Transit. Follow [the self-hosted reference](deploy/self-hosted/README.md) for verified PostgreSQL TLS and independent recovery material.

## Integration and verification

- Use `develop` for integration and `main` for reviewed releases. Describe the revision and evidence when tagging a source checkpoint.
- Run `go vet ./...` and relevant `go test` packages from `backend/`. Use `bash scripts/test-platform-postgres.sh` from the repository root when the disposable PostgreSQL target is available. From `frontend/`, run `npm test`, `npm run lint`, and `npm run build` for UI changes.
- Report skipped integration checks, baseline failures, and pending live acceptance with the tested revision. Record source integration, provider acceptance, and production deployment independently.
