-- Require effective privileges on the exact projection, including inherited
-- rights. In particular, a reader with current values cannot serve metadata.
WITH projection(tbl, cols) AS (VALUES
    ('public.organization_members', ARRAY['organization_id','user_id','role']),
    ('public.environments', ARRAY['id','project_id','name']),
    ('public.vault_projects', ARRAY['project_id']),
    ('public.jwt_keys', ARRAY['kid','public_key','alg','status']),
    ('public.api_keys', ARRAY['id','expires_at']),
    ('public.secret_leases', ARRAY['id','api_key_id']),
    ('public.audit_log', ARRAY['user_id','project_id','action','environment','details',
                               'ip_address','prev_hash','entry_hash']),
    ('public.audit_chain_head', ARRAY['id','entry_hash','revision']),
    ('keepsave_secret.entries', ARRAY['secret_id','project_id','environment_id','environment',
                                     'secret_key','revision','created_at','updated_at']),
    ('keepsave_secret.current_values', ARRAY['secret_id','project_id','revision','encrypted_key',
                                            'key_nonce','encrypted_value','value_nonce'])
), relations AS (
    SELECT c.oid AS rel, n.nspname||'.'||c.relname AS tbl
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON c.relnamespace=n.oid
    WHERE n.nspname IN ('public','keepsave_secret','keepsave_metadata','keepsave_revoke','keepsave_mutate')
      AND c.relkind IN ('r','v','p','m','f')
)
SELECT current_user=session_user
   AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
   AND NOT pg_has_role(current_user, $1::text::name, 'MEMBER')
   AND NOT pg_has_role($1::text::name, current_user, 'MEMBER')
   AND NOT has_schema_privilege($1::text::name,'keepsave_secret','USAGE')
   AND NOT EXISTS (
       SELECT 1 FROM unnest(ARRAY['public','keepsave_metadata','keepsave_secret']) s(name)
       WHERE NOT has_schema_privilege(name,'USAGE') OR has_schema_privilege(name,'CREATE')
   )
   AND has_function_privilege('keepsave_metadata.lock_project(uuid,uuid,uuid,uuid,uuid,uuid)','EXECUTE')
   AND has_function_privilege('keepsave_metadata.presented_key(text)','EXECUTE')
   AND has_function_privilege('keepsave_secret.current_session(uuid,uuid,text,timestamptz)','EXECUTE')
   AND has_function_privilege('keepsave_secret.lock_agent(uuid,uuid,uuid,uuid,text)','EXECUTE')
   -- Current-only installations need no historical function. A login that
   -- can execute it must be used only with the historical profile.
   AND COALESCE(has_function_privilege(
       to_regprocedure('keepsave_secret.read_revision(uuid,uuid,bigint)'), 'EXECUTE'
   ), false) = $2::boolean
   AND NOT COALESCE(has_function_privilege(
       $1::text::name, to_regprocedure('keepsave_secret.read_revision(uuid,uuid,bigint)'), 'EXECUTE'
   ), false)
   AND has_table_privilege('keepsave_secret.current_values','SELECT')
   AND has_table_privilege('keepsave_secret.entries','SELECT')
   AND has_table_privilege('keepsave_secret.audit_entries','INSERT')
   AND has_table_privilege('keepsave_secret.vault_jobs','INSERT')
   AND has_column_privilege('public.audit_chain_head','revision','UPDATE')
   AND has_column_privilege('public.audit_chain_head','entry_hash','UPDATE')
   AND NOT EXISTS (
       SELECT 1 FROM projection p, unnest(p.cols) c(col)
       WHERE NOT has_column_privilege(p.tbl,c.col,'SELECT')
   )
   AND NOT EXISTS (
       SELECT 1 FROM relations r LEFT JOIN projection p ON r.tbl=p.tbl
       JOIN pg_catalog.pg_attribute a ON a.attrelid=r.rel AND a.attnum>0 AND NOT a.attisdropped
       WHERE (has_column_privilege(r.rel,a.attnum,'SELECT')
              AND (p.tbl IS NULL OR NOT (a.attname::text=ANY(p.cols))))
          OR (has_column_privilege(r.rel,a.attnum,'UPDATE')
              AND (r.tbl<>'public.audit_chain_head' OR a.attname NOT IN ('entry_hash','revision')))
   )
   AND NOT EXISTS (
       SELECT 1 FROM relations
       WHERE has_table_privilege(rel,'DELETE,TRUNCATE,TRIGGER')
          OR (has_any_column_privilege(rel,'INSERT')
              AND tbl NOT IN ('keepsave_secret.audit_entries','keepsave_secret.vault_jobs'))
   )
FROM pg_catalog.pg_roles WHERE rolname=current_user
