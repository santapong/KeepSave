-- On a Go-migrated PostgreSQL database after project-metadata-grants.sql.
-- Run once as the trusted owner with psql -v ON_ERROR_STOP=1 -v vault=...
-- The vault login is separate from the metadata reader and session writer.
BEGIN;
CREATE SCHEMA keepsave_secret;
REVOKE ALL ON SCHEMA keepsave_secret FROM PUBLIC;
GRANT USAGE ON SCHEMA public, keepsave_secret, keepsave_metadata TO :"vault";
GRANT EXECUTE ON FUNCTION keepsave_metadata.lock_project(uuid,uuid,uuid,uuid,uuid,uuid) TO :"vault";
GRANT EXECUTE ON FUNCTION keepsave_metadata.presented_key(text) TO :"vault";
GRANT SELECT (organization_id, user_id, role) ON public.organization_members TO :"vault";
GRANT SELECT (id, project_id, name) ON public.environments TO :"vault";
GRANT SELECT (project_id) ON public.vault_projects TO :"vault";
GRANT SELECT (kid, public_key, status, alg) ON public.jwt_keys TO :"vault";
GRANT SELECT (id,expires_at) ON public.api_keys TO :"vault";
GRANT SELECT (id, api_key_id) ON public.secret_leases TO :"vault";

-- Only compare the caller's session binding. Do not expose stored hashes.
CREATE FUNCTION keepsave_secret.current_session(actor uuid, caller uuid,
        presented_hash text, expiry timestamptz)
RETURNS boolean LANGUAGE sql SECURITY DEFINER STRICT
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.session_tokens s
        WHERE s.user_id=actor AND s.id=caller AND s.token_hash=presented_hash
          AND NOT s.revoked AND s.expires_at=expiry AND s.expires_at>clock_timestamp()
    );
$$;
REVOKE ALL ON FUNCTION keepsave_secret.current_session(uuid,uuid,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION keepsave_secret.current_session(uuid,uuid,text,timestamptz) TO :"vault";

-- The parent key is already locked by lock_project. Bind the live issuance,
-- parent grant and lease to the same actor and project, then lock the lease.
CREATE FUNCTION keepsave_secret.lock_agent(actor uuid, project uuid, parent uuid,
        lease uuid, token text)
RETURNS TABLE (environment text, keys text[], scopes text[], valid boolean,
               valid_until timestamptz)
LANGUAGE sql SECURITY DEFINER STRICT
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT l.environment::text, COALESCE(l.secret_keys,'{}'::text[]), k.scopes,
           i.expires_at>clock_timestamp() AND l.expires_at>clock_timestamp()
           AND (k.expires_at IS NULL OR l.expires_at<=k.expires_at)
           AND (k.environment IS NULL OR l.environment=k.environment),
           LEAST(i.expires_at,l.expires_at,k.expires_at)
    FROM public.agent_token_issuance i
    JOIN public.secret_leases l ON l.id=i.lease_id AND l.project_id=i.project_id
    JOIN public.api_keys k ON k.id=l.api_key_id AND k.project_id=l.project_id
    WHERE i.jti=token AND i.lease_id=lease AND i.user_id=actor
      AND k.user_id=actor AND k.project_id=project AND k.id=parent AND NOT l.revoked
      AND NOT EXISTS (SELECT 1 FROM public.token_denylist d
                      WHERE d.jti=token AND d.expires_at>clock_timestamp())
    FOR SHARE OF l, i;
$$;
REVOKE ALL ON FUNCTION keepsave_secret.lock_agent(uuid,uuid,uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION keepsave_secret.lock_agent(uuid,uuid,uuid,uuid,text) TO :"vault";

-- Enumerate metadata separately. Select encrypted bytes only for an admitted
-- entry's current revision. Never grant raw key, payload or history tables.
CREATE VIEW keepsave_secret.entries AS
    SELECT v.secret_id, v.project_id, v.environment_id, e.name AS environment,
           v.secret_key, v.revision, s.created_at, s.updated_at
    FROM public.vault_entries v
    JOIN public.environments e ON e.id=v.environment_id AND e.project_id=v.project_id
    LEFT JOIN public.secrets s ON s.id=v.secret_id AND s.project_id=v.project_id
    WHERE NOT v.deleted;

CREATE VIEW keepsave_secret.current_values WITH (security_barrier=true) AS
    SELECT r.project_id, r.secret_id, r.revision, k.encrypted_key, k.nonce AS key_nonce,
           r.encrypted_value, r.nonce AS value_nonce
    FROM public.vault_entries v
    JOIN public.vault_revisions r ON r.secret_id=v.secret_id AND r.project_id=v.project_id
                                  AND r.revision=v.revision
    JOIN public.vault_keys k ON k.id=r.key_id AND k.project_id=r.project_id
    WHERE NOT v.deleted;
GRANT SELECT ON keepsave_secret.entries, keepsave_secret.current_values TO :"vault";

-- Audit verification covers the whole existing chain. New records are
-- append-only, restricted to the read action and its local vault job.
GRANT SELECT (user_id, project_id, action, environment, details, ip_address, prev_hash, entry_hash)
    ON public.audit_log TO :"vault";
GRANT SELECT (id, entry_hash, revision), UPDATE (entry_hash, revision)
    ON public.audit_chain_head TO :"vault";
CREATE VIEW keepsave_secret.audit_entries AS
    SELECT id, user_id, project_id, action, environment, details, ip_address, prev_hash, entry_hash
    FROM public.audit_log
    WHERE action='secret.read' AND user_id IS NOT NULL AND project_id IS NOT NULL
      AND ip_address='' AND environment<>'' AND prev_hash IS NOT NULL AND entry_hash IS NOT NULL
      AND details->>'secret_id' IS NOT NULL AND details->>'key' IS NOT NULL
      AND (details->>'revision')::bigint>0
      AND details=jsonb_build_object('secret_id',(details->>'secret_id')::uuid,
            'key',details->>'key','revision',(details->>'revision')::bigint)
    WITH LOCAL CHECK OPTION;
CREATE VIEW keepsave_secret.vault_jobs AS
    SELECT id, kind, payload, effect, max_attempts FROM public.outbox_jobs
    WHERE kind='vault.event' AND effect='local' AND max_attempts=5
      AND payload->>'project_id' IS NOT NULL AND payload->>'secret_id' IS NOT NULL
      AND (payload->>'revision')::bigint>0
      AND payload=jsonb_build_object('project_id',(payload->>'project_id')::uuid,
            'secret_id',(payload->>'secret_id')::uuid,'revision',(payload->>'revision')::bigint,
            'action','secret.read')
    WITH LOCAL CHECK OPTION;
GRANT INSERT ON keepsave_secret.audit_entries, keepsave_secret.vault_jobs TO :"vault";
COMMIT;
