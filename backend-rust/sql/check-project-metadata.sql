-- Require the effective reader grants used by this profile. Catch accidental
-- table-wide grants (including inherited ones) even on newly added columns.
WITH projection(tbl, cols) AS (VALUES
    ('public.users', ARRAY['id']),
    ('public.jwt_keys', ARRAY['kid','alg','status','public_key']),
    ('public.session_tokens', ARRAY['id','user_id','token_hash','expires_at','revoked',
                                    'created_at','ip_address','user_agent']),
    ('public.projects', ARRAY['id','name','description','owner_id','allowed_origins',
                              'embed_policy_enabled','created_at','updated_at','deleted_at','organization_id']),
    ('public.organization_members', ARRAY['organization_id','user_id','role']),
    ('public.token_denylist', ARRAY['jti','expires_at']),
    ('public.secret_leases', ARRAY['id','api_key_id','project_id','revoked','expires_at',
                                   'environment','secret_keys']),
    ('public.api_keys', ARRAY['id','project_id','environment','expires_at','scopes']),
    ('public.environments', ARRAY['id','project_id','name']),
    ('public.secrets', ARRAY['id','project_id','environment_id','key']),
    ('public.vault_entries', ARRAY['secret_id','project_id','environment_id','secret_key']),
    ('public.vault_revisions', ARRAY['secret_id','project_id','revision','operation','created_at','actor_id']),
    ('public.vault_keys', ARRAY[]::text[])
)
SELECT current_user = session_user
   AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
   AND has_schema_privilege('public', 'USAGE')
   AND NOT has_schema_privilege('public', 'CREATE')
   AND has_schema_privilege('keepsave_metadata', 'USAGE')
   AND NOT has_schema_privilege('keepsave_metadata', 'CREATE')
   AND has_function_privilege('keepsave_metadata.presented_key(text)', 'EXECUTE')
   AND has_function_privilege('keepsave_metadata.lock_project(uuid,uuid,uuid,uuid,uuid,uuid)', 'EXECUTE')
   AND NOT EXISTS (
       SELECT 1 FROM projection p, unnest(p.cols) c(col)
       WHERE NOT has_column_privilege(p.tbl, c.col, 'SELECT')
   )
   AND NOT EXISTS (
       SELECT 1 FROM projection p JOIN pg_catalog.pg_attribute a ON a.attrelid = p.tbl::regclass
       WHERE a.attnum > 0 AND NOT a.attisdropped
         AND NOT (a.attname::text = ANY(p.cols))
         AND has_column_privilege(a.attrelid, a.attnum, 'SELECT')
   )
   AND NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON c.relnamespace = n.oid
       WHERE n.nspname IN ('public','keepsave_metadata','keepsave_revoke','keepsave_secret','keepsave_mutate')
         AND c.relkind IN ('r','v','p','f','m')
         AND (has_any_column_privilege(c.oid, 'INSERT,UPDATE')
              OR has_table_privilege(c.oid, 'DELETE,TRUNCATE,TRIGGER')
              OR (has_any_column_privilege(c.oid, 'SELECT') AND NOT EXISTS (
                  SELECT 1 FROM projection p WHERE p.tbl::regclass = c.oid
              )))
   )
FROM pg_catalog.pg_roles WHERE rolname = current_user
