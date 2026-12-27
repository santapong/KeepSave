-- Check effective privileges, including inherited grants, before accepting writes.
-- An absent relation or helper also fails the readiness check.
SELECT current_user = session_user
   AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
   AND NOT pg_has_role($1::text::name, current_user, 'MEMBER')
   AND NOT pg_has_role(current_user, $1::text::name, 'MEMBER')
   AND NOT has_schema_privilege($1::text::name, 'keepsave_revoke', 'USAGE')
   AND NOT has_any_column_privilege($1::text::name, 'public.session_tokens', 'INSERT,UPDATE')
   AND NOT has_table_privilege($1::text::name, 'public.session_tokens', 'DELETE,TRUNCATE')
   AND NOT has_schema_privilege('keepsave_revoke', 'CREATE')
   AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace
                   WHERE nspname IN ('keepsave_secret','keepsave_mutate') AND has_schema_privilege(oid,'USAGE'))
   AND has_schema_privilege('keepsave_revoke', 'USAGE')
   AND has_schema_privilege('public', 'USAGE')
   AND has_function_privilege('keepsave_revoke.lock_targets(uuid,uuid,uuid)', 'EXECUTE')
   AND has_function_privilege('keepsave_revoke.current_session(uuid,uuid,text,timestamptz)', 'EXECUTE')
   AND has_column_privilege('keepsave_revoke.active_sessions', 'revoked', 'UPDATE')
   AND has_column_privilege('keepsave_revoke.active_sessions', 'id', 'SELECT')
   AND has_column_privilege('keepsave_revoke.active_sessions', 'user_id', 'SELECT')
   AND has_table_privilege('keepsave_revoke.audit_entries', 'INSERT')
   AND has_table_privilege('keepsave_revoke.identity_jobs', 'INSERT')
   AND has_column_privilege('public.audit_chain_head', 'entry_hash', 'UPDATE')
   AND has_column_privilege('public.audit_chain_head', 'revision', 'UPDATE')
   AND has_column_privilege('public.audit_chain_head', 'id', 'SELECT')
   AND has_column_privilege('public.audit_chain_head', 'entry_hash', 'SELECT')
   AND has_column_privilege('public.audit_chain_head', 'revision', 'SELECT')
   AND NOT has_column_privilege('public.users', 'password_hash', 'SELECT')
   AND NOT has_column_privilege('public.jwt_keys', 'private_key_encrypted', 'SELECT')
   AND NOT has_column_privilege('public.session_tokens', 'token_hash', 'SELECT')
   AND NOT has_column_privilege('public.projects', 'encrypted_dek', 'SELECT')
   AND NOT has_column_privilege('public.api_keys', 'hashed_key', 'SELECT')
   AND NOT has_any_column_privilege('public.secrets', 'SELECT')
   AND NOT has_any_column_privilege('public.vault_keys', 'SELECT')
   AND NOT has_any_column_privilege('public.vault_entries', 'SELECT')
   AND NOT EXISTS (
       SELECT 1 FROM unnest(ARRAY['public.users','public.session_tokens','public.jwt_keys',
           'public.audit_log','public.outbox_jobs','public.projects','public.secrets']) AS t(tbl)
       WHERE has_any_column_privilege(tbl, 'INSERT,UPDATE')
          OR has_table_privilege(tbl, 'DELETE,TRUNCATE,TRIGGER')
   )
   AND NOT EXISTS (
       SELECT 1 FROM unnest(ARRAY['kid','alg','public_key','status']) AS k(col)
       WHERE NOT has_column_privilege('public.jwt_keys', col, 'SELECT')
   )
   AND NOT EXISTS (
       SELECT 1 FROM unnest(ARRAY['user_id','project_id','action','environment','details',
           'ip_address','prev_hash','entry_hash']) AS a(col)
       WHERE NOT has_column_privilege('public.audit_log', col, 'SELECT')
   )
FROM pg_catalog.pg_roles WHERE rolname = current_user
