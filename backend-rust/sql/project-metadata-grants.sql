-- Install once as the trusted owner after authenticated-read-grants.sql.
-- psql -v ON_ERROR_STOP=1 -v reader=<dedicated non-owner login>
BEGIN;
CREATE SCHEMA keepsave_metadata;
REVOKE ALL ON SCHEMA keepsave_metadata FROM PUBLIC;
GRANT USAGE ON SCHEMA keepsave_metadata TO :"reader";

GRANT SELECT (role) ON public.organization_members TO :"reader";
GRANT SELECT (id, project_id, name) ON public.environments TO :"reader";
GRANT SELECT (id, project_id, environment_id, key) ON public.secrets TO :"reader";
GRANT SELECT (secret_id, project_id, environment_id, secret_key)
    ON public.vault_entries TO :"reader";
GRANT SELECT (secret_id, project_id, revision, operation, created_at, actor_id)
    ON public.vault_revisions TO :"reader";

-- No SELECT on hashed_key. Return authority only for the presented digest.
CREATE FUNCTION keepsave_metadata.presented_key(presented_hash text)
RETURNS TABLE (id uuid, user_id uuid, project_id uuid, environment text,
               scopes text[], expired boolean)
LANGUAGE sql SECURITY DEFINER STRICT
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT k.id, k.user_id, k.project_id, k.environment::text, k.scopes,
           k.expires_at IS NOT NULL AND k.expires_at <= clock_timestamp()
    FROM public.api_keys k WHERE k.hashed_key = presented_hash;
$$;
REVOKE ALL ON FUNCTION keepsave_metadata.presented_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION keepsave_metadata.presented_key(text) TO :"reader";

-- The reader cannot UPDATE any table. Acquire the same row locks, in the
-- same order, as the Go authority guard. Hold them through the projection.
CREATE FUNCTION keepsave_metadata.lock_project(
    actor uuid, project uuid, expected_owner uuid, expected_org uuid,
    caller_session uuid, caller_key uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    subject_count integer;
BEGIN
    IF num_nonnulls(caller_session, caller_key) <> 1
        OR actor IS NULL OR expected_owner IS NULL OR project IS NULL
        OR '00000000-0000-0000-0000-000000000000'::uuid IN (actor, expected_owner)
    THEN RETURN false; END IF;

    PERFORM u.id FROM public.users u WHERE u.id IN (actor, expected_owner)
        ORDER BY u.id FOR SHARE;
    GET DIAGNOSTICS subject_count = ROW_COUNT;
    IF subject_count <> (CASE WHEN actor = expected_owner THEN 1 ELSE 2 END)
    THEN RETURN false; END IF;

    IF expected_org IS NOT NULL THEN
        PERFORM o.id FROM public.organizations o WHERE o.id = expected_org FOR SHARE;
        IF NOT FOUND THEN RETURN false; END IF;
    ELSIF actor <> expected_owner THEN
        RETURN false;
    END IF;

    PERFORM p.id FROM public.projects p
        WHERE p.id = project AND p.deleted_at IS NULL AND p.owner_id = expected_owner
          AND p.organization_id IS NOT DISTINCT FROM expected_org FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;

    IF expected_org IS NOT NULL THEN
        PERFORM a.epoch FROM public.member_authority_state a
            WHERE a.organization_id = expected_org AND a.user_id = actor
              AND a.active AND a.epoch >= 1 FOR SHARE;
        IF NOT FOUND THEN RETURN false; END IF;
        PERFORM m.role FROM public.organization_members m
            WHERE m.organization_id = expected_org AND m.user_id = actor
              AND m.role IN ('viewer','editor','promoter','admin') FOR SHARE;
        IF NOT FOUND THEN RETURN false; END IF;
    END IF;

    IF caller_session IS NOT NULL THEN
        PERFORM s.id FROM public.session_tokens s
            WHERE s.id = caller_session AND s.user_id = actor
              AND NOT s.revoked AND s.expires_at > clock_timestamp() FOR SHARE;
    ELSE
        PERFORM k.id FROM public.api_keys k
            WHERE k.id = caller_key AND k.user_id = actor AND k.project_id = project
              AND (k.expires_at IS NULL OR k.expires_at > clock_timestamp()) FOR SHARE;
    END IF;
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION keepsave_metadata.lock_project(uuid,uuid,uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION keepsave_metadata.lock_project(uuid,uuid,uuid,uuid,uuid,uuid) TO :"reader";
COMMIT;
