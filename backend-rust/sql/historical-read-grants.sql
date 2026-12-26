-- Apply once as the trusted owner after secret-read-grants.sql. Only the
-- login used with KEEPSAVE_RUST_HISTORICAL_READS=1 should have EXECUTE.
BEGIN;
CREATE FUNCTION keepsave_secret.read_revision(project uuid, secret uuid, requested bigint)
RETURNS TABLE (encrypted_key bytea, key_nonce bytea, encrypted_value bytea, value_nonce bytea)
LANGUAGE sql SECURITY DEFINER STRICT
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT k.encrypted_key, k.nonce, r.encrypted_value, r.nonce
    FROM public.vault_entries v
    JOIN public.projects p ON p.id=v.project_id AND p.deleted_at IS NULL
    JOIN public.vault_revisions r ON r.project_id=v.project_id AND r.secret_id=v.secret_id
    JOIN public.vault_keys k ON k.project_id=r.project_id AND k.id=r.key_id
    WHERE v.project_id=project AND v.secret_id=secret AND NOT v.deleted
      AND requested BETWEEN 1 AND v.revision AND r.revision=requested;
$$;
REVOKE ALL ON FUNCTION keepsave_secret.read_revision(uuid,uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION keepsave_secret.read_revision(uuid,uuid,bigint) TO :"vault";
COMMIT;
