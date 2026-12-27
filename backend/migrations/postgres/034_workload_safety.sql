-- Latest self-report only. The key is its identity, not a caller-supplied label.
CREATE TABLE api_key_health (
    key_id UUID PRIMARY KEY REFERENCES api_keys(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('success','vault_denied','provider_rejected','provider_unavailable')),
    reported_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

-- One record per committed seal, not per copy (live mirror, snapshot or backup).
-- A repeated nonce for the same data key must abort the transaction. The
-- migration intentionally fails on conflicting history rather than rewriting it.
-- Tombstones have an empty nonce. Restrict the index to the 96-bit GCM format.
CREATE UNIQUE INDEX vault_revision_key_nonce
    ON vault_revisions(key_id, nonce) WHERE octet_length(nonce) = 12;

CREATE TABLE vault_key_usage (
    key_id UUID PRIMARY KEY REFERENCES vault_keys(id),
    sealed_revisions BIGINT NOT NULL CHECK (sealed_revisions > 0)
);
INSERT INTO vault_key_usage(key_id, sealed_revisions)
    SELECT key_id, COUNT(*) FROM vault_revisions
    WHERE operation <> 'delete' GROUP BY key_id;

-- Both the Go owner and Rust's existing constrained store function insert into
-- this journal. No new privileges for the Rust login are necessary.
CREATE FUNCTION keepsave_count_sealed_revision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO vault_key_usage(key_id, sealed_revisions) VALUES (NEW.key_id, 1)
    ON CONFLICT (key_id) DO UPDATE SET sealed_revisions = vault_key_usage.sealed_revisions + 1;
    RETURN NEW;
END $$;
CREATE TRIGGER vault_count_sealed_revision AFTER INSERT ON vault_revisions
    FOR EACH ROW WHEN (NEW.operation <> 'delete')
    EXECUTE FUNCTION keepsave_count_sealed_revision();
