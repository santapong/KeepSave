-- Run once as the trusted schema owner using psql -v ON_ERROR_STOP=1 -v writer=...
-- Supply an existing dedicated login with CONNECT and no inherited write privileges.
-- Fail on a pre-existing schema rather than reusing objects from another owner.
BEGIN;
CREATE SCHEMA keepsave_revoke;
REVOKE ALL ON SCHEMA keepsave_revoke FROM PUBLIC;
GRANT USAGE ON SCHEMA public, keepsave_revoke TO :"writer";

-- FOR UPDATE on users would otherwise require granting UPDATE on an identity column.
-- Restrict the privileged helper to the same row locks used by the Go service.
CREATE FUNCTION keepsave_revoke.lock_targets(actor uuid, caller uuid, target uuid)
RETURNS TABLE (session_id uuid, revoked boolean)
LANGUAGE plpgsql SECURITY DEFINER STRICT
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM u.id FROM public.users u WHERE u.id = actor FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    RETURN QUERY
        SELECT s.id, s.revoked FROM public.session_tokens s
        WHERE s.user_id = actor AND s.id IN (caller, target)
        ORDER BY s.id FOR UPDATE;
END;
$$;
REVOKE ALL ON FUNCTION keepsave_revoke.lock_targets(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION keepsave_revoke.lock_targets(uuid, uuid, uuid) TO :"writer";

-- The caller can recheck the presented token, but cannot read other token hashes.
CREATE FUNCTION keepsave_revoke.current_session(actor uuid, caller uuid, presented_hash text, expiry timestamptz)
RETURNS boolean LANGUAGE sql SECURITY DEFINER STRICT
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.session_tokens s
        WHERE s.user_id = actor AND s.id = caller AND NOT s.revoked
          AND s.token_hash = presented_hash AND s.expires_at = expiry
          AND s.expires_at > clock_timestamp()
    );
$$;
REVOKE ALL ON FUNCTION keepsave_revoke.current_session(uuid, uuid, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION keepsave_revoke.current_session(uuid, uuid, text, timestamptz) TO :"writer";
GRANT SELECT (kid, public_key, status, alg) ON public.jwt_keys TO :"writer";

-- This auto-updatable view excludes revoked rows. A successful UPDATE removes
-- the row from this view, so it cannot be used to reactivate a session.
CREATE VIEW keepsave_revoke.active_sessions AS
    SELECT id, user_id, revoked FROM public.session_tokens WHERE NOT revoked;
GRANT SELECT (id, user_id), UPDATE (revoked) ON keepsave_revoke.active_sessions TO :"writer";

-- Native verification reads the existing chained fields. Inserts are confined
-- to this action and a local identity job. The writer cannot edit old events.
GRANT SELECT (user_id, project_id, action, environment, details, ip_address, prev_hash, entry_hash)
    ON public.audit_log TO :"writer";
GRANT SELECT (id, entry_hash, revision), UPDATE (entry_hash, revision)
    ON public.audit_chain_head TO :"writer";
CREATE VIEW keepsave_revoke.audit_entries AS
    SELECT id, user_id, project_id, action, environment, details, ip_address, prev_hash, entry_hash
    FROM public.audit_log
    WHERE action = 'auth.session_revoked' AND user_id IS NOT NULL AND project_id IS NULL
      AND environment = '' AND prev_hash IS NOT NULL AND entry_hash IS NOT NULL
      AND details = jsonb_build_object('session_id', (details->>'session_id')::uuid)
      AND details->>'session_id' IS NOT NULL
    WITH LOCAL CHECK OPTION;
GRANT INSERT ON keepsave_revoke.audit_entries TO :"writer";

CREATE VIEW keepsave_revoke.identity_jobs AS
    SELECT id, kind, payload, effect, max_attempts FROM public.outbox_jobs
    WHERE kind = 'identity.event' AND effect = 'local' AND max_attempts = 5
      AND payload->>'actor_id' IS NOT NULL AND payload #>> '{details,session_id}' IS NOT NULL
      AND payload = jsonb_build_object(
          'actor_id', (payload->>'actor_id')::uuid,
          'action', 'auth.session_revoked',
          'details', jsonb_build_object('session_id', (payload #>> '{details,session_id}')::uuid))
    WITH LOCAL CHECK OPTION;
GRANT INSERT ON keepsave_revoke.identity_jobs TO :"writer";
COMMIT;
