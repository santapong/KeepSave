"""Compare the Go and opt-in Rust metadata routes on one disposable Go vault."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
import json
import secrets
import signal
import subprocess
import time
import uuid

from robot.api import logger
from robot.api.deco import keyword, library
from AuthParity import AuthParity, INVALID, PROJECTS, bearer, request, session_id


def error(status, message, symbol=None):
    detail = {'code': status, 'message': message}
    if symbol:
        detail['error_code'] = symbol
    return {'error': detail}


MISSING_AUTH = error(401, 'authorization header required')
MISSING_PROJECT = error(404, 'project not found')
HIDDEN_SECRET = error(404, 'secret not found')
FORBIDDEN = error(403, 'forbidden', 'FORBIDDEN')
NOT_FOUND = error(404, 'not found', 'NOT_FOUND')
KEYS = '/api/v1/api-keys'


def versions(project, secret):
    return f'{project}/secrets/{secret}/versions'


@library(scope='SUITE')
class MetadataParity(AuthParity):
    @keyword
    def start_metadata_stack(self):
        self.start_parity_stack()
        f = self.fixture
        self.owner = bearer(self.people['alice'][1])
        self.viewer = bearer(self.people['bob'][1])
        self.personal = PROJECTS + '/' + self.project_ids['personal']
        self.assigned = PROJECTS + '/' + self.project_ids['assigned']
        # Keep every value and credential inside Python, including on failure.
        self.canary = secrets.token_hex(24)
        self.item = self._create(self.personal, 'HISTORY_PUBLIC')
        self.history = versions(self.personal, self.item)
        self.team_item = self._create(self.assigned, 'TEAM_PUBLIC')
        self.team_history = versions(self.assigned, self.team_item)
        self._update(self.personal, self.item, 1)
        for path in (self.personal, self.history):
            assert f._request(path, headers=self.owner)[0] == 404, 'new route exposed without opt-in'
        f.stop_public_api()
        grants = Path(__file__).resolve().parents[1] / 'sql/project-metadata-grants.sql'
        f._sql("\\set reader parity_reader\n" + grants.read_text())
        self.metadata_env = {'KEEPSAVE_RUST_AUTH_READS': '1', 'KEEPSAVE_RUST_PROJECT_METADATA': '1',
                             'KEEPSAVE_RUST_RESPONSE_TIMEZONE': self.zone}
        f._start_rust_api('parity_reader', self.metadata_env)
        f._json('/readyz', 200)

    def _create(self, project, name, environment='alpha'):
        row = self._go('POST', project + '/secrets', 201, self.owner, {
            'environment': environment, 'key': name, 'value': self.canary,
        })['secret']
        assert row['revision'] == 1 and row['value'] == self.canary
        return str(uuid.UUID(row['id']))

    def _update(self, project, secret, revision):
        row = self._go('PUT', project + '/secrets/' + secret, 200, self.owner, {
            'expected_revision': revision, 'value': self.canary + str(revision),
        })['secret']
        assert row['revision'] == revision + 1

    def _key(self, scope, environment='alpha'):
        payload = {'name': 'metadata-' + uuid.uuid4().hex, 'project_id': self.project_ids['personal'],
                   'scopes': [scope]}
        if environment:
            payload['environment'] = environment
        data = self._go('POST', KEYS, 201, self.owner, payload)
        return str(uuid.UUID(data['api_key']['id'])), {'X-API-Key': data['raw_key']}

    def _expect_revisions(self, path, headers, operations, newest=None, actor=True):
        rows = self._compare(path, headers, 200)
        assert self.canary not in json.dumps(rows), 'history returned a synthetic secret value'
        assert isinstance(rows, list) and len(rows) == len(operations), 'unexpected revision count'
        for index, (row, operation) in enumerate(zip(rows, operations)):
            expected = {'revision': (newest or len(rows)) - index, 'operation': operation}
            if actor:
                expected['actor_id'] = self.people['alice'][0]
            assert set(row) == set(expected) | {'created_at'}, 'wrong history metadata fields'
            assert all(row[k] == v for k, v in expected.items()), 'unexpected revision metadata'
            assert datetime.fromisoformat(row['created_at']).tzinfo is not None

    @keyword
    def owner_and_viewer_see_only_project_and_revision_metadata(self):
        for name, headers in [('personal', self.owner), ('assigned', self.owner), ('assigned', self.viewer)]:
            project_id = self.project_ids[name]
            body = self._compare(PROJECTS + '/' + project_id, headers, 200)
            assert self.canary not in json.dumps(body) and set(body) == {'project'}
            row = body['project']
            expected = {'id': project_id, 'name': name, 'description': 'parity-' + name,
                        'owner_id': self.people['alice'][0], 'allowed_origins': [],
                        'embed_policy_enabled': False}
            assert set(row) == set(expected) | {'created_at', 'updated_at'}
            assert all(row[k] == v for k, v in expected.items()), 'unexpected project detail'
            for field in ('created_at', 'updated_at'):
                assert datetime.fromisoformat(row[field]).tzinfo is not None
        self._expect_revisions(self.history, self.owner, ['update', 'create'])
        for headers in (self.owner, self.viewer):
            self._expect_revisions(self.team_history, headers, ['create'])

    @keyword
    def project_details_preserve_embed_settings_and_uuids(self):
        origins = ['https://alpha.example.invalid', 'https://uat.example.invalid']
        self._go('PUT', self.personal + '/embed-config', 200, self.owner, {
            'allowed_origins': origins, 'embed_policy_enabled': True,
        })
        try:
            project = self.project_ids['personal']
            for spelling in (project, project.upper(), project.replace('-', ''), 'urn:uuid:' + project):
                path = PROJECTS + '/' + spelling
                row = self._compare(path, self.owner, 200)['project']
                assert row['id'] == project and row['allowed_origins'] == origins
                assert row['embed_policy_enabled'] is True
            self._expect_revisions(versions(self.personal, self.item.replace('-', '')),
                                   self.owner, ['update', 'create'])
        finally:
            self._go('PUT', self.personal + '/embed-config', 200, self.owner, {
                'allowed_origins': [], 'embed_policy_enabled': False,
            })

    @keyword
    def project_reads_require_active_authority_at_every_role(self):
        member = f"organization_id='{self.org}' AND user_id='{self.people['bob'][0]}'"
        try:
            for role in ('viewer', 'editor', 'promoter', 'admin'):
                self.fixture._sql(f"UPDATE organization_members SET role='{role}' WHERE {member};")
                self._compare(self.assigned, self.viewer, 200)
                self._expect_revisions(self.team_history, self.viewer, ['create'])
            # Simulate a stale membership row while the authority state is inactive.
            self.fixture._sql(f'UPDATE member_authority_state SET active=false WHERE {member};')
            self._compare(self.assigned, self.viewer, 404, MISSING_PROJECT)
            self._compare(self.team_history, self.viewer, 403, FORBIDDEN)
        finally:
            self.fixture._sql(f"UPDATE organization_members SET role='viewer' WHERE {member};"
                              f"UPDATE member_authority_state SET active=true WHERE {member};")

    @keyword
    def missing_foreign_deleted_and_malformed_resources_match(self):
        for identifier, status, denial in [
            (self.project_ids['private'], 403, error(403, 'forbidden')),
            (self.project_ids['deleted'], 404, MISSING_PROJECT),
            (str(uuid.uuid4()), 404, MISSING_PROJECT),
            ('bad-id', 400, error(400, 'invalid project id')),
        ]:
            project = PROJECTS + '/' + identifier
            for path in (project, versions(project, self.item)):
                self._compare(path, self.owner, status, denial)
        key = {'X-API-Key': self.key}
        for secret in (str(uuid.uuid4()), self.team_item):
            path = versions(self.personal, secret)
            self._compare(path, self.owner, 404, NOT_FOUND)
            self._compare(path, key, 404, HIDDEN_SECRET)
        path = versions(self.personal, 'bad-id')
        self._compare(path, self.owner, 400, error(400, 'invalid secret ID'))
        self._compare(path, key, 400, error(400, 'invalid resource id'))

    @keyword
    def missing_expired_revoked_and_agent_credentials_match(self):
        expired = self._login('alice')
        self.fixture._sql(f"UPDATE session_tokens SET expires_at=now()-interval '2 seconds' "
                          f"WHERE id='{session_id(expired)}';")
        revoked = bearer(self._login('alice'))
        for path in (self.personal, self.history):
            self._compare(path, revoked, 200)
        self._go('POST', '/api/v1/auth/logout', 204, revoked)
        agent = bearer(self._issue_agent()[3]['token'])
        for path in (self.personal, self.history):
            self._compare(path, {}, 401, MISSING_AUTH)
            self._compare(path, {'Authorization': 'Basic fixture'}, 401,
                          error(401, 'invalid authorization format'))
            for headers in (bearer('invalid-fixture-token'), bearer(expired), revoked):
                self._compare(path, headers, 401, INVALID)
            self._compare(path, agent, 403, error(403, 'agent token not permitted for this operation'))

    @keyword
    def key_precedence_and_lifetime_match_each_route(self):
        key_id, valid = self._key('read:HISTORY_PUBLIC')
        invalid = {'X-API-Key': 'invalid-fixture-key'}
        self._compare(self.personal, valid, 401, MISSING_AUTH)
        self._compare(self.personal, {**self.owner, **invalid}, 200)
        self._compare(self.history, {**self.owner, **invalid}, 401, error(401, 'invalid api key'))
        self._compare(self.history, {**self.owner, 'X-API-Key': ''}, 200)
        self._expect_revisions(self.history, {**self.viewer, **valid}, ['update', 'create'])
        self._go('DELETE', KEYS + '/' + key_id, 204, self.owner)
        self._compare(self.history, valid, 401, error(401, 'invalid api key'))
        key_id, expired = self._key('read')
        self._compare(self.history, expired, 200)
        self.fixture._sql(f"UPDATE api_keys SET expires_at=now()-interval '2 seconds' WHERE id='{key_id}';")
        self._compare(self.history, expired, 401, error(401, 'api key expired'))

    @keyword
    def key_scope_checks_project_action_environment_and_actual_secret(self):
        _, scoped = self._key('read:HISTORY_*')
        _, write_only = self._key('write')
        _, all_environments = self._key('read:HISTORY_PUBLIC', environment=None)
        other_name = self._create(self.personal, 'OTHER_NAME')
        other_env = self._create(self.personal, 'HISTORY_PUBLIC', 'uat')
        self._expect_revisions(self.history + '?environment=ALPHA', scoped, ['update', 'create'])
        self._compare(self.team_history, scoped, 403, error(403, 'api key not scoped to this project'))
        self._compare(self.history, write_only, 403, FORBIDDEN)
        self._compare(self.history + '?environment=uat', scoped, 403, FORBIDDEN)
        self._expect_revisions(versions(self.personal, other_env), all_environments, ['create'])
        for secret in (other_env, other_name):
            path = versions(self.personal, secret)
            self._expect_revisions(path, self.owner, ['create'])
            self._compare(path, scoped, 404, HIDDEN_SECRET)

    @keyword
    def query_environment_precedes_the_json_body(self):
        key = {'X-API-Key': self.key}
        success = self._compare(self.history, key, 200)
        # Go checks the first query value, falling back to a JSON environment
        # if that value is absent or empty. The actual secret must still match.
        uat = {'environment': 'uat'}
        for query, payload, expected in [
            ('', uat, (403, FORBIDDEN)),
            ('?environment=alpha&environment=uat', uat, (200, success)),
            ('?environment=uat&environment=alpha', uat, (403, FORBIDDEN)),
            ('?environment=&environment=alpha', uat, (403, FORBIDDEN)),
            ('?environment=uat;ignored&environment=alpha', uat, (200, success)),
            ('?environment=uat%ZZ&environment=alpha', uat, (200, success)),
            ('?environment=alpha%3Bignored&environment=alpha', uat, (403, FORBIDDEN)),
            ('', {'Environment': 'alpha', 'environment': 'prod'}, (403, FORBIDDEN)),
            ('', {'Environment': 'prod', 'environment': 'alpha'}, (200, success)),
            ('', {'environment': 'prod', 'Environment': None}, (403, FORBIDDEN)),
            ('', {'environment': 1, 'Environment': 'prod'}, (200, success)),
            ('', {'environment': 'uat', 'padding': 'x' * (1 << 20)}, (200, success)),
        ]:
            path = self.history + query
            for name, port in [('Go', self.go_port), ('Rust', self.fixture.port)]:
                result = request(port, 'GET', path, key, payload)
                assert result == expected, f'{name} environment precedence mismatch (HTTP {result[0]})'
            logger.info(f'GET {path} with JSON environment: Go and Rust matched HTTP {expected[0]} and JSON')

    @keyword
    def deleted_history_and_nullable_actor_stay_metadata_only(self):
        item = self._create(self.personal, 'REMOVED')
        self._go('DELETE', self.personal + '/secrets/' + item + '?expected_revision=1', 204, self.owner)
        path = versions(self.personal, item)
        self._expect_revisions(path, self.owner, ['delete', 'create'])
        self._compare(path, {'X-API-Key': self.key}, 404, HIDDEN_SECRET)
        # Older journals can lack an actor. Add a separate synthetic tombstone
        # with empty payloads in the disposable fixture, leaving Go rows immutable.
        absent = str(uuid.uuid4())
        self.fixture._sql(f"""
            BEGIN;
            INSERT INTO vault_entries(secret_id,project_id,environment_id,secret_key,revision,key_id,deleted)
            SELECT '{absent}',project_id,environment_id,'NO_ACTOR',1,key_id,true
            FROM vault_entries WHERE secret_id='{item}';
            INSERT INTO vault_revisions(secret_id,project_id,revision,key_id,encrypted_value,nonce,operation)
            SELECT secret_id,project_id,revision,key_id,''::bytea,''::bytea,'delete'
            FROM vault_entries WHERE secret_id='{absent}';
            COMMIT;
        """)
        self._expect_revisions(versions(self.personal, absent), self.owner, ['delete'], actor=False)

    @keyword
    def history_stops_at_the_latest_hundred_revisions(self):
        item = self._create(self.personal, 'LONG_HISTORY')
        # Go refills the global request budget in whole one-second intervals.
        # Keep the real setup writes below 100/s even on fast local SSDs.
        start = time.monotonic()
        for revision in range(1, 101):
            time.sleep(max(0, start + revision / 80 - time.monotonic()))
            self._update(self.personal, item, revision)
        self._expect_revisions(versions(self.personal, item), self.owner, ['update'] * 100, newest=101)

    @keyword
    def assigned_owner_also_requires_active_membership(self):
        alice = self.people['alice'][0]
        self.fixture._sql(f"DELETE FROM organization_members "
                          f"WHERE organization_id='{self.org}' AND user_id='{alice}';")
        try:
            for path in (self.assigned, self.team_history):
                self._compare(path, self.owner, 403, error(403, 'forbidden'))
        finally:
            self.fixture._sql(f"INSERT INTO organization_members(organization_id,user_id,role) "
                              f"VALUES ('{self.org}','{alice}','admin');")

    @keyword
    def waiting_reads_lose_access_when_membership_is_revoked(self):
        f = self.fixture
        bob = self.people['bob'][0]
        for path, expected in [(self.assigned, (404, MISSING_PROJECT)), (self.team_history, (403, FORBIDDEN))]:
            self._compare(path, self.viewer, 200)
            try:
                change = f"DELETE FROM organization_members WHERE organization_id='{self.org}' AND user_id='{bob}'"
                self._change_while_blocked(path, self.viewer, bob, change, expected)
                self._compare(path, self.viewer, 403, error(403, 'forbidden'))
            finally:
                f._sql(f"INSERT INTO organization_members(organization_id,user_id,role) "
                       f"VALUES ('{self.org}','{bob}','viewer') ON CONFLICT DO NOTHING;")
            self._compare(path, self.viewer, 200)

    @keyword
    def waiting_reads_recheck_the_presented_session_and_api_key(self):
        alice = self.people['alice'][0]
        token = self._login('alice')
        self._compare(self.personal, bearer(token), 200)
        change = f"UPDATE session_tokens SET revoked=true WHERE id='{session_id(token)}' AND user_id='{alice}'"
        self._change_while_blocked(self.personal, bearer(token), alice, change, (404, MISSING_PROJECT))
        self._compare(self.personal, bearer(token), 401, INVALID)

        key_id, key = self._key('read')
        self._compare(self.history, key, 200)
        change = f"DELETE FROM api_keys WHERE id='{key_id}' AND user_id='{alice}'"
        self._change_while_blocked(self.history, key, alice, change, (403, FORBIDDEN))
        self._compare(self.history, key, 401, error(401, 'invalid api key'))

    @keyword
    def waiting_history_rechecks_narrowed_key_scope(self):
        alice = self.people['alice'][0]
        for assignment in ("scopes=ARRAY['read:OTHER_*']", "environment='uat'"):
            key_id, key = self._key('read')
            self._compare(self.history, key, 200)
            change = f"UPDATE api_keys SET {assignment} WHERE id='{key_id}' AND user_id='{alice}'"
            self._change_while_blocked(self.history, key, alice, change, (403, FORBIDDEN))
            self._compare(self.history, key, 404, HIDDEN_SECRET)

    def _change_while_blocked(self, path, headers, actor, change, expected):
        # Hold the subject lock until *both* servers have passed the initial
        # project check. A waiter may be queued behind the other waiter.
        f = self.fixture
        marker = 'metadata_' + uuid.uuid4().hex

        def wait_for_clients(count):
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                observed = f._sql(f"""
                    WITH RECURSIVE blocked(pid) AS (
                      SELECT pid FROM pg_stat_activity WHERE application_name='{marker}'
                        AND state='idle in transaction'
                      UNION
                      SELECT a.pid FROM blocked b, pg_stat_activity a
                      WHERE b.pid=ANY(pg_blocking_pids(a.pid))
                    ) SELECT count(*) FROM blocked;
                """)
                if int(observed.stdout.strip()) == count + 1:
                    return
                time.sleep(0.01)
            raise AssertionError(f'expected {count} blocked clients at the subject lock')

        args = [f._pg('psql'), '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', str(f.root),
                '-p', str(f.pg_port), '-U', 'fixture_admin', '-d', 'postgres']
        with ThreadPoolExecutor(max_workers=2) as clients, subprocess.Popen(
            args, cwd=f.root, env=f.env, stdin=subprocess.PIPE, text=True,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        ) as locker:
            try:
                locker.stdin.write(f"BEGIN; SET LOCAL application_name='{marker}'; "
                                   "SET LOCAL idle_in_transaction_session_timeout='6s'; "
                                   f"SELECT id FROM users WHERE id='{actor}' FOR UPDATE;\n")
                locker.stdin.flush()
                wait_for_clients(0)
                reads = [clients.submit(request, port, 'GET', path, headers)
                         for port in (self.go_port, f.port)]
                wait_for_clients(2)
                locker.stdin.write(change + "; COMMIT;\n")
            finally:
                locker.stdin.close()
                locker.wait(timeout=5)
            assert locker.returncode == 0, 'the authority change failed'
            for name, read in zip(('Go', 'Rust'), reads):
                status, body = read.result(timeout=8)
                assert (status, body) == expected, f'{name} returned unexpected queued response (HTTP {status})'
        logger.info(f'GET {path}: both blocked on subject authority, then both returned HTTP {expected[0]}')

    @keyword
    def metadata_reader_excludes_values_credentials_and_writes(self):
        f = self.fixture
        for method, path in [('GET', self.personal + '/secrets/' + self.item),
                             ('GET', self.history + '/1'), ('POST', self.history + '/1/restore')]:
            assert f._request(path, method, self.owner)[0] == 404, 'Rust exposed a vault value or restore'
        result = f._sql("""
            SELECT EXISTS (
              SELECT 1 FROM (VALUES
                ('api_keys','hashed_key'), ('users','password_hash'), ('jwt_keys','private_key_encrypted'),
                ('projects','encrypted_dek'), ('projects','dek_nonce'), ('vault_keys','encrypted_key'),
                ('vault_keys','nonce'), ('secrets','encrypted_value'), ('secrets','value_nonce'),
                ('vault_revisions','encrypted_value'), ('vault_revisions','nonce')
              ) AS private(tbl,col) WHERE has_column_privilege(current_user,tbl,col,'SELECT')
            ), EXISTS (
              SELECT 1 FROM pg_catalog.pg_class c
              WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','f')
                AND (has_any_column_privilege(current_user,c.oid,'INSERT,UPDATE')
                     OR has_table_privilege(current_user,c.oid,'DELETE,TRUNCATE,TRIGGER'))
            );
        """, role='parity_reader')
        assert result.stdout.strip() == 'f|f', 'reader can see private material or mutate a table'

    def _refuse_startup(self, reason, **overrides):
        f = self.fixture
        env = {**f.env, **self.metadata_env, 'KEEPSAVE_RUST_LISTEN': '127.0.0.1:0',
               'KEEPSAVE_RUST_DATABASE_URL': f._database_url('parity_reader'), **overrides}
        try:
            result = subprocess.run([str(f.binary)], env=env, cwd=f.root, timeout=10,
                                    stdin=subprocess.DEVNULL, capture_output=True)
        except subprocess.TimeoutExpired:
            raise AssertionError('invalid metadata configuration did not prevent startup') from None
        assert result.returncode > 0 and b'LISTENING' not in result.stdout
        assert reason.encode() in result.stderr, 'unexpected metadata startup failure reason'

    @keyword
    def missing_metadata_privileges_block_readiness_and_startup(self):
        f = self.fixture
        self._refuse_startup('project metadata requires authenticated reads', KEEPSAVE_RUST_AUTH_READS='0')
        for grant in ('EXECUTE ON FUNCTION keepsave_metadata.presented_key(text)',
                      'EXECUTE ON FUNCTION keepsave_metadata.lock_project(uuid,uuid,uuid,uuid,uuid,uuid)',
                      'SELECT (operation) ON public.vault_revisions'):
            f._sql(f'REVOKE {grant} FROM parity_reader;')
            try:
                f._json('/healthz', 200)
                body, _ = f._json('/readyz', 503)
                assert body == {'status': 'unavailable', 'database': 'connected', 'project_metadata': 'unavailable'}
                self._refuse_startup('project metadata privileges are invalid')
                logger.info(f'Missing {grant}: readiness 503, new process refused to listen')
            finally:
                f._sql(f'GRANT {grant} TO parity_reader;')
            f._json('/readyz', 200)
        self._compare(self.personal, self.owner, 200)
        self._compare(self.history, {'X-API-Key': self.key}, 200)

    @keyword
    def excess_metadata_privileges_block_readiness_and_startup(self):
        f = self.fixture
        f._sql('CREATE ROLE metadata_extra NOLOGIN; GRANT metadata_extra TO parity_reader;')
        for grant in ('SELECT (encrypted_value) ON public.secret_versions',
                      'SELECT (hashed_key) ON public.api_keys',
                      'SELECT (nonce) ON public.vault_revisions',
                      'CREATE ON SCHEMA public',
                      'UPDATE (name) ON public.projects'):
            f._sql(f'GRANT {grant} TO metadata_extra;')
            try:
                f._json('/healthz', 200)
                body, _ = f._json('/readyz', 503)
                assert body.get('project_metadata') == 'unavailable'
                self._refuse_startup('project metadata privileges are invalid')
                logger.info(f'Inherited {grant}: readiness 503, new process refused to listen')
            finally:
                f._sql(f'REVOKE {grant} FROM metadata_extra;')
            f._json('/readyz', 200)

    @keyword
    def metadata_reads_are_free_of_audit_and_outbox_writes(self):
        def snapshot():
            return self.fixture._sql("""
                SELECT revision, (SELECT count(*) FROM audit_log), (SELECT count(*) FROM outbox_jobs)
                FROM audit_chain_head;
            """).stdout.strip()

        before = snapshot()
        assert before, 'missing Go audit head'
        self._compare(self.personal, self.owner, 200)
        self._compare(self.history, self.owner, 200)
        self._compare(self.history, {'X-API-Key': self.key}, 200)
        self._compare(self.personal, self.viewer, 403, error(403, 'forbidden'))
        assert snapshot() == before, 'a metadata read changed the audit head, audit or outbox count'

    @keyword
    def unavailable_database_denies_reads_and_recovery_restores_them(self):
        key = {'X-API-Key': self.key}
        unavailable = error(503, 'service temporarily unavailable', 'SERVICE_UNAVAILABLE')
        paths = [(self.personal, self.owner), (self.history, self.owner), (self.history, key)]
        for path, headers in paths:
            self._compare(path, headers, 200)
        f = self.fixture
        f._stop(f.database, signal.SIGINT)
        try:
            self._compare(self.personal, self.owner, 503, unavailable)
            self._compare(self.history, self.owner, 503, unavailable)
            # The Go API-key middleware treats lookup failures as invalid keys.
            self._compare(self.history, key, 401, error(401, 'invalid api key'))
        finally:
            f._start_database()
        f._json('/readyz', 200)
        for path, headers in paths:
            self._compare(path, headers, 200)
