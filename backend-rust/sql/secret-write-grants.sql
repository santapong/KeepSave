-- Apply once after secret-read-grants.sql as the trusted schema owner.
-- psql -X -v ON_ERROR_STOP=1 -v writer=<dedicated mutation login> ...
BEGIN;
CREATE SCHEMA keepsave_mutate;
REVOKE ALL ON SCHEMA keepsave_mutate FROM PUBLIC;
GRANT USAGE ON SCHEMA public, keepsave_metadata, keepsave_secret, keepsave_mutate TO :"writer";
GRANT EXECUTE ON FUNCTION keepsave_metadata.lock_project(uuid,uuid,uuid,uuid,uuid,uuid),
    keepsave_metadata.presented_key(text),
    keepsave_secret.current_session(uuid,uuid,text,timestamptz) TO :"writer";
GRANT SELECT (organization_id,user_id,role) ON public.organization_members TO :"writer";
GRANT SELECT (id,project_id,name) ON public.environments TO :"writer";
GRANT SELECT (id,expires_at) ON public.api_keys TO :"writer";
GRANT SELECT (kid,public_key,status,alg) ON public.jwt_keys TO :"writer";
GRANT SELECT ON keepsave_secret.entries TO :"writer";
GRANT SELECT (id,entry_hash,revision), UPDATE (entry_hash,revision)
    ON public.audit_chain_head TO :"writer";

-- No access to the raw key table, prior wrapping keys or payloads.
CREATE VIEW keepsave_mutate.active_keys WITH (security_barrier=true) AS
    SELECT vp.project_id,k.id AS key_id,k.encrypted_key,k.nonce
    FROM public.vault_projects vp
    JOIN public.vault_keys k ON k.id=vp.current_key_id AND k.project_id=vp.project_id
    JOIN public.projects p ON p.id=vp.project_id AND p.deleted_at IS NULL;
GRANT SELECT ON keepsave_mutate.active_keys TO :"writer";

CREATE VIEW keepsave_mutate.audit_entries AS
    SELECT id,user_id,project_id,action,environment,details,ip_address,prev_hash,entry_hash
    FROM public.audit_log
    WHERE action IN ('secret.created','secret.updated')
      AND user_id IS NOT NULL AND project_id IS NOT NULL AND ip_address=''
      AND environment<>'' AND prev_hash IS NOT NULL AND entry_hash IS NOT NULL
      AND details->>'secret_id' IS NOT NULL AND details->>'key' IS NOT NULL
      AND (details->>'revision')::bigint>0
      AND details=jsonb_build_object('secret_id',(details->>'secret_id')::uuid,
            'key',details->>'key','revision',(details->>'revision')::bigint)
    WITH LOCAL CHECK OPTION;
CREATE VIEW keepsave_mutate.vault_jobs AS
    SELECT id,kind,payload,effect,max_attempts FROM public.outbox_jobs
    WHERE kind='vault.event' AND effect='local' AND max_attempts=5
      AND payload->>'action' IN ('secret.created','secret.updated')
      AND payload->>'project_id' IS NOT NULL AND payload->>'secret_id' IS NOT NULL
      AND (payload->>'revision')::bigint>0
      AND payload=jsonb_build_object('project_id',(payload->>'project_id')::uuid,
            'secret_id',(payload->>'secret_id')::uuid,'revision',(payload->>'revision')::bigint,
            'action',payload->>'action')
    WITH LOCAL CHECK OPTION;
GRANT INSERT ON keepsave_mutate.audit_entries, keepsave_mutate.vault_jobs TO :"writer";

-- No direct INSERT or UPDATE on any vault table. Bind the already locked
-- project and current key to this transaction's exact audit and outbox rows.
-- The existing constraint triggers refer to public tables by unqualified name.
CREATE FUNCTION keepsave_mutate.store_value(
    p_project uuid, p_secret uuid, p_env uuid, p_name text, p_previous bigint,
    p_actor uuid, p_key uuid, p_cipher bytea, p_nonce bytea, p_audit uuid, p_job uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER STRICT
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_revision bigint := p_previous + 1;
    v_operation text := CASE WHEN p_previous=0 THEN 'create' ELSE 'update' END;
    v_action text := CASE WHEN p_previous=0 THEN 'secret.created' ELSE 'secret.updated' END;
BEGIN
    -- Existing enrolled names are immutable and can predate the byte cap.
    IF p_previous<0 OR (p_previous=0 AND octet_length(p_name) NOT BETWEEN 1 AND 255)
       OR octet_length(p_nonce)<>12 OR octet_length(p_cipher) NOT BETWEEN 17 AND 1048592
       OR NOT EXISTS (
           SELECT 1 FROM public.vault_projects v
           JOIN public.projects p ON p.id=v.project_id AND p.deleted_at IS NULL
           JOIN public.environments e ON e.id=p_env AND e.project_id=p.id
           JOIN public.audit_log a ON a.id=p_audit AND a.project_id=p.id
           JOIN public.audit_chain_head h ON h.id=1 AND h.entry_hash=a.entry_hash
           JOIN public.outbox_jobs j ON j.id=p_job
           WHERE v.project_id=p_project AND v.current_key_id=p_key
             AND a.xmin=pg_current_xact_id()::xid AND j.xmin=pg_current_xact_id()::xid
             AND a.user_id=p_actor AND a.action=v_action AND a.environment=e.name
             AND a.details=jsonb_build_object('secret_id',p_secret,'revision',v_revision,'key',p_name)
             AND j.kind='vault.event' AND j.effect='local' AND j.max_attempts=5
             AND j.payload=jsonb_build_object('project_id',p_project,'secret_id',p_secret,
                                              'revision',v_revision,'action',v_action)
       )
    THEN RAISE EXCEPTION 'vault write binding failed'; END IF;

    IF p_previous=0 THEN
        INSERT INTO public.vault_entries(secret_id,project_id,environment_id,secret_key,revision,key_id)
            VALUES(p_secret,p_project,p_env,p_name,v_revision,p_key);
        INSERT INTO public.secrets(id,project_id,environment_id,key,encrypted_value,value_nonce)
            VALUES(p_secret,p_project,p_env,p_name,p_cipher,p_nonce);
    ELSE
        UPDATE public.vault_entries SET revision=v_revision,key_id=p_key
            WHERE secret_id=p_secret AND project_id=p_project AND environment_id=p_env
              AND secret_key=p_name AND revision=p_previous AND NOT deleted;
        IF NOT FOUND THEN RETURN false; END IF;
        UPDATE public.secrets SET encrypted_value=p_cipher,value_nonce=p_nonce,updated_at=now()
            WHERE id=p_secret AND project_id=p_project AND environment_id=p_env AND key=p_name;
        IF NOT FOUND THEN RAISE EXCEPTION 'vault live row missing'; END IF;
    END IF;
    INSERT INTO public.vault_revisions(secret_id,project_id,revision,key_id,encrypted_value,nonce,operation,actor_id)
        VALUES(p_secret,p_project,v_revision,p_key,p_cipher,p_nonce,v_operation,p_actor);

    -- Run Go's deferred consistency checks while still inside the owner
    -- function. The application login cannot read the underlying journal.
    SET CONSTRAINTS public.vault_live_journal_guard, public.vault_entry_journal_guard IMMEDIATE;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION keepsave_mutate.store_value(uuid,uuid,uuid,text,bigint,uuid,uuid,bytea,bytea,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION keepsave_mutate.store_value(uuid,uuid,uuid,text,bigint,uuid,uuid,bytea,bytea,uuid,uuid) TO :"writer";
COMMIT;
