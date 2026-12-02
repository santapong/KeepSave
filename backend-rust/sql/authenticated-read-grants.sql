-- Apply with psql -v reader=<dedicated existing role> in the KeepSave database.
-- The login also needs CONNECT. Use a non-owner role without inherited write privileges.
BEGIN;
GRANT USAGE ON SCHEMA public TO :"reader";
GRANT SELECT (id) ON public.users TO :"reader";
GRANT SELECT (id,user_id,token_hash,expires_at,revoked,created_at,ip_address,user_agent)
    ON public.session_tokens TO :"reader";
GRANT SELECT (kid,alg,status,public_key) ON public.jwt_keys TO :"reader";
GRANT SELECT (id,name,description,owner_id,allowed_origins,embed_policy_enabled,created_at,
              updated_at,deleted_at,organization_id) ON public.projects TO :"reader";
GRANT SELECT (organization_id,user_id) ON public.organization_members TO :"reader";
GRANT SELECT (jti,expires_at) ON public.token_denylist TO :"reader";
GRANT SELECT (id,api_key_id,project_id,revoked,expires_at,environment,secret_keys)
    ON public.secret_leases TO :"reader";
GRANT SELECT (id,project_id,environment,expires_at,scopes) ON public.api_keys TO :"reader";
COMMIT;
