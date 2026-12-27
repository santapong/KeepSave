-- Effective grants for the mutation login. $1 is the metadata reader and $2 is the value reader.
WITH projection(tbl, cols) AS (VALUES
    ('public.organization_members', ARRAY['organization_id','user_id','role']),
    ('public.environments', ARRAY['id','project_id','name']),
    ('public.jwt_keys', ARRAY['kid','public_key','alg','status']),
    ('public.api_keys', ARRAY['id','expires_at']),
    ('public.audit_chain_head', ARRAY['id','entry_hash','revision']),
    ('keepsave_secret.entries', ARRAY['secret_id','project_id','environment_id','environment',
                                     'secret_key','revision','created_at','updated_at']),
    ('keepsave_mutate.active_keys', ARRAY['project_id','key_id','encrypted_key','nonce'])
), relations AS (
    SELECT c.oid AS rel, n.nspname||'.'||c.relname AS tbl
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON c.relnamespace=n.oid
    WHERE n.nspname IN ('public','keepsave_secret','keepsave_metadata','keepsave_revoke','keepsave_mutate')
      AND c.relkind IN ('r','v','p','m','f')
)
SELECT current_user=session_user
   -- Do not admit a writer against a pre-034 schema or a disabled
   -- journal guard. Catalog inspection needs no access to vault values.
   AND to_regclass('public.vault_key_usage') IS NOT NULL
   AND EXISTS (
       SELECT 1 FROM pg_catalog.pg_index i
       WHERE i.indrelid=to_regclass('public.vault_revisions')
         AND i.indexrelid=to_regclass('public.vault_revision_key_nonce')
         AND i.indisunique AND i.indisready AND i.indisvalid AND i.indnkeyatts=2
         AND pg_catalog.pg_get_indexdef(i.indexrelid,1,true)='key_id'
         AND pg_catalog.pg_get_indexdef(i.indexrelid,2,true)='nonce'
         AND pg_catalog.pg_get_expr(i.indpred,i.indrelid)='(octet_length(nonce) = 12)'
   )
   AND EXISTS (
       SELECT 1 FROM pg_catalog.pg_trigger t
       WHERE t.tgrelid=to_regclass('public.vault_revisions')
         AND t.tgname='vault_count_sealed_revision' AND t.tgenabled IN ('O','A')
         AND t.tgtype=5 -- AFTER INSERT FOR EACH ROW
         AND t.tgfoid=to_regprocedure('public.keepsave_count_sealed_revision()')
   )
   AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
   AND NOT EXISTS (
       SELECT 1 FROM unnest(ARRAY[$1::text,$2::text]) login(name)
       WHERE pg_has_role(current_user, login.name::name, 'MEMBER')
          OR pg_has_role(login.name::name, current_user, 'MEMBER')
          OR has_schema_privilege(login.name::name,'keepsave_mutate','USAGE')
          OR has_function_privilege(login.name::name,
               'keepsave_mutate.store_value(uuid,uuid,uuid,text,bigint,uuid,uuid,bytea,bytea,uuid,uuid)','EXECUTE')
   )
   AND NOT EXISTS (
       SELECT 1 FROM unnest(ARRAY['public','keepsave_metadata','keepsave_secret','keepsave_mutate']) s(name)
       WHERE NOT has_schema_privilege(name,'USAGE') OR has_schema_privilege(name,'CREATE')
   )
   AND has_function_privilege('keepsave_metadata.lock_project(uuid,uuid,uuid,uuid,uuid,uuid)','EXECUTE')
   AND has_function_privilege('keepsave_metadata.presented_key(text)','EXECUTE')
   AND has_function_privilege('keepsave_secret.current_session(uuid,uuid,text,timestamptz)','EXECUTE')
   AND NOT COALESCE(has_function_privilege(
       to_regprocedure('keepsave_secret.read_revision(uuid,uuid,bigint)'), 'EXECUTE'
   ), false)
   AND has_function_privilege(
       'keepsave_mutate.store_value(uuid,uuid,uuid,text,bigint,uuid,uuid,bytea,bytea,uuid,uuid)','EXECUTE')
   AND has_table_privilege('keepsave_mutate.active_keys','SELECT')
   AND has_table_privilege('keepsave_secret.entries','SELECT')
   AND has_table_privilege('keepsave_mutate.audit_entries','INSERT')
   AND has_table_privilege('keepsave_mutate.vault_jobs','INSERT')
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
              AND tbl NOT IN ('keepsave_mutate.audit_entries','keepsave_mutate.vault_jobs'))
   )
FROM pg_catalog.pg_roles WHERE rolname=current_user
