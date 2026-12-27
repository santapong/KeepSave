"""Current-value parity against Go on two isolated clones of the same Go vault.

Keep credentials, values, response bodies and SQL state inside Python. Robot
sees only operation labels, statuses, counts and sanitized assertions.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime
from pathlib import Path
import http.client
import json
import os
import secrets
import signal
import subprocess
import time
import uuid

from robot.api import logger
from robot.api.deco import keyword, library

from AuthParity import AuthParity, INVALID, PROJECTS, SESSIONS, bearer, session_id
from MetadataParity import FORBIDDEN, HIDDEN_SECRET, KEYS, MISSING_AUTH, MISSING_PROJECT, NOT_FOUND, error

INTERNAL = error(500, 'internal error', 'INTERNAL')
LEGACY_DENIAL = error(403, 'forbidden')
INVALID_KEY = error(401, 'invalid api key')
FIELDS = {'id', 'project_id', 'environment_id', 'key', 'value', 'revision', 'created_at', 'updated_at'}
ALPHA = ('host', 'url', 'loop', 'nested', 'current')
DATABASES = ('go_reference', 'postgres')

# The audit hash includes the actor, project, environment, details and IP.
# Compare absolute counts, every read link and every read job. IDs and
# timestamps generated independently by the two writers are excluded.
STATE = """
SELECT jsonb_build_object(
  'head', (SELECT entry_hash FROM audit_chain_head WHERE id=1),
  'revision', (SELECT revision FROM audit_chain_head WHERE id=1),
  'audit_count', (SELECT count(*) FROM audit_log),
  'job_count', (SELECT count(*) FROM outbox_jobs),
  'audit', (SELECT COALESCE(jsonb_agg(
      jsonb_build_array(user_id, project_id, environment, details, ip_address, prev_hash, entry_hash)
      ORDER BY entry_hash), '[]') FROM audit_log WHERE action='secret.read'),
  'jobs', (SELECT COALESCE(jsonb_agg(
      jsonb_build_array(kind, payload, effect, max_attempts, status, attempt, fence)
      ORDER BY payload), '[]') FROM outbox_jobs WHERE payload->>'action'='secret.read')
);
"""


def read(port, path, headers, payload=None):
    with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=8)) as conn:
        body = json.dumps(payload) if payload is not None else None
        conn.request('GET', path, body=body, headers={
            'User-Agent': 'KeepSave-Robot-Parity', 'Content-Type': 'application/json', **headers})
        response = conn.getresponse()
        raw = response.read((64 << 10) + 1)
        assert len(raw) <= 64 << 10, 'unexpected response size'
        assert response.headers.get_content_type() == 'application/json', 'expected JSON response'
        return response.status, json.loads(raw), response.getheader('Cache-Control')


@library(scope='SUITE')
class SecretReadParity(AuthParity):
    @keyword
    def start_secret_read_stack(self):
        self.cloned = False
        self.start_parity_stack()
        self._seed_values()
        f = self.fixture
        f.stop_public_api()
        self._stop_go()
        f._sql("\\connect template1\nCREATE DATABASE go_reference TEMPLATE postgres;")
        self._start_go('go_reference')

        grants = Path(__file__).resolve().parents[1] / 'sql'
        self.env = {'KEEPSAVE_RUST_AUTH_READS': '1', 'KEEPSAVE_RUST_PROJECT_METADATA': '1',
                    'KEEPSAVE_RUST_RESPONSE_TIMEZONE': self.zone}
        f._sql("\\set reader parity_reader\n" + (grants / 'project-metadata-grants.sql').read_text())
        f._start_rust_api('parity_reader', self.env)
        for path in (self.collection, self.item):
            assert f._request(path, headers=self.owner)[0] == 404, 'values exposed by metadata profile'
        f.stop_public_api()

        self.key_file = f.root / 'fixture.master'
        with os.fdopen(os.open(self.key_file, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600), 'wb') as file:
            file.write(self.master)
        f._sql('CREATE ROLE parity_vault LOGIN; GRANT CONNECT ON DATABASE postgres TO parity_vault;')
        f._sql("\\set vault parity_vault\n" + (grants / 'secret-read-grants.sql').read_text())
        self.env.update(KEEPSAVE_RUST_SECRET_READS='1',
                        KEEPSAVE_RUST_SECRET_DATABASE_URL=f._database_url('parity_vault'),
                        KEEPSAVE_RUST_MASTER_KEY_FILE=str(self.key_file))
        f._start_rust_api('parity_reader', self.env)
        f._json('/readyz', 200)
        assert self._same_state()['head'], 'missing initial Go audit chain'
        self.cloned = True

    @keyword
    def stop_secret_read_stack(self):
        try:
            if self.cloned:
                self._same_state()
                self._stop_go()
                self._start_go('postgres')
                self._go('GET', SESSIONS, 200, self.owner)
                logger.info('Go restarted on the Rust database and verified the final audit chain.')
        finally:
            self.stop_parity_stack()

    def _seed_values(self):
        self.owner = bearer(self.people['alice'][1])
        self.member = bearer(self.people['bob'][1])
        self.personal = PROJECTS + '/' + self.project_ids['personal']
        self.team = PROJECTS + '/' + self.project_ids['assigned']
        self.collection = self.personal + '/secrets?environment=alpha'
        self.team_list = self.team + '/secrets?environment=alpha'
        self.rows = {}
        self.env_names = {}
        self.canary = secrets.token_hex(24)
        self.item = self._create('current', 'TEST_KEY', self.canary + '-old')
        current = self.canary + '-ไทย-☀\n\x00<>&"'
        updated = self._go('PUT', self.item, 200, self.owner,
                           {'value': current, 'expected_revision': 1})['secret']
        assert updated['revision'] == 2 and updated['value'] == current
        self._go('POST', self.personal + '/rotate-keys', 200, self.owner)
        updated['revision'] = 3
        self.rows['current'] = updated
        self.host = self._create('host', 'DB_HOST', self.canary + '-alpha')
        self.url = self._create('url', 'DB_URL', 'https://${DB_HOST}/db')
        self._create('loop', 'LOOP', '${LOOP}')
        self._create('nested', 'NESTED', '${DB_URL}|$DB_HOST|{{DB_HOST}}|%DB_HOST%')
        self.uat = self._create('uat', 'TEST_KEY', self.canary + '-uat', 'uat')
        self._create('missing', 'UNKNOWN', '${ABSENT}', 'uat')
        self._create('prod', 'ALLOWED', self.canary + '-prod', 'prod')
        self.team_item = self._create('team', 'TEAM_KEY', self.canary + '-team', project=self.team)
        self._import_boundary_values()
        self.removed = self._create('removed', 'REMOVED', self.canary + '-removed')
        self._go('DELETE', self.removed + '?expected_revision=1', 204, self.owner)
        self.bad = self._malformed_record()
        self.all_alpha = {'X-API-Key': self.key}
        self.db_key = self._key('read:DB_*')[1]
        self.expiring_key = self._key('read:DB_*')
        self.url_key = self._key('read:DB_URL')[1]
        self.empty_key = self._key('read:NOT_HERE')[1]
        self.write_key = self._key('write')[1]
        self.prod_key = self._key('read:ALLOWED', 'prod')[1]
        self.any_env = self._key('read:TEST_KEY', None)[1]
        self.queued_keys = [self._key('read') for _ in range(3)]
        self.waiting = [self._login('alice') for _ in range(2)]
        self.revoked = bearer(self._login('alice'))
        self._go('POST', '/api/v1/auth/logout', 204, self.revoked)
        expired = self._login('alice')
        self.fixture._sql(f"UPDATE session_tokens SET expires_at=now()-interval '2 seconds' "
                          f"WHERE id='{session_id(expired)}';")
        self.expired = bearer(expired)
        _, _, lease, minted = self._issue_agent()
        self.agent = bearer(minted['token'])
        self.lease = str(uuid.UUID(lease['lease']['id']))

    def _create(self, label, name, value, environment='alpha', project=None):
        base = (project or self.personal) + '/secrets'
        row = self._go('POST', base, 201, self.owner, {
            'environment': environment, 'key': name, 'value': value,
        })['secret']
        assert row['revision'] == 1 and row['value'] == value, 'Go fixture failed to store a value'
        self.rows[label] = row
        self.env_names[label] = environment
        return base + '/' + str(uuid.UUID(row['id']))

    def _key(self, scope, environment='alpha'):
        payload = {'name': 'read-' + uuid.uuid4().hex, 'project_id': self.project_ids['personal'],
                   'scopes': [scope]}
        if environment:
            payload['environment'] = environment
        key = self._go('POST', KEYS, 201, self.owner, payload)
        return str(uuid.UUID(key['api_key']['id'])), {'X-API-Key': key['raw_key']}

    def _import_boundary_values(self):
        # Go's quoted escape grammar permits non-UTF8 bytes. The largest input fits
        # Go's 1 MiB ingress limit but exceeds the 4 MiB collection limit after
        # encoding each '<' as six JSON bytes. Neither value is written to a file.
        for env, name, value in [('uat', 'EMPTY', ''), ('uat', 'BYTE_CHECK', r'"\xe2\x82"'),
                                 ('prod', 'BIG', '<' * 710_000)]:
            result = self._go('POST', self.team + '/env-import', 200, self.owner, {
                'environment': env, 'content': f'{name}={value}', 'overwrite': False,
            })['result']
            assert result['created'] == [name], 'unexpected Go import outcome'
        project = self.project_ids['assigned']
        for label, name, expected in [('empty', 'EMPTY', ''), ('bytes', 'BYTE_CHECK', '\ufffd\ufffd')]:
            row = self.fixture._sql(f"""
                SELECT s.id, s.environment_id, e.revision FROM secrets s
                JOIN vault_entries e ON e.project_id=s.project_id AND e.secret_id=s.id
                WHERE s.project_id='{project}' AND s.key='{name}';
            """).stdout.strip().split('|')
            self.rows[label] = {'id': str(uuid.UUID(row[0])), 'environment_id': str(uuid.UUID(row[1])),
                                'project_id': project, 'key': name, 'revision': int(row[2]), 'value': expected}
            self.env_names[label] = 'uat'

    def _malformed_record(self):
        # A separate synthetic invalid ciphertext sorts after a good prod row.
        # No Go journal row or immutability trigger is changed.
        ident = str(uuid.uuid4())
        project = self.project_ids['personal']
        self.fixture._sql(f"""
            BEGIN;
            INSERT INTO secrets(id,project_id,environment_id,key,encrypted_value,value_nonce)
                SELECT '{ident}', project_id, id, 'Z_DAMAGED', gen_random_bytes(17), gen_random_bytes(12)
                FROM environments WHERE project_id='{project}' AND name='prod';
            INSERT INTO vault_entries(secret_id,project_id,environment_id,secret_key,revision,key_id)
                SELECT s.id, s.project_id, s.environment_id, s.key, 1, p.current_key_id
                FROM secrets s JOIN vault_projects p ON s.project_id=p.project_id WHERE s.id='{ident}';
            INSERT INTO vault_revisions(secret_id,project_id,revision,key_id,encrypted_value,nonce,operation)
                SELECT s.id, s.project_id, 1, e.key_id, s.encrypted_value, s.value_nonce, 'create'
                FROM secrets s JOIN vault_entries e ON e.secret_id=s.id WHERE s.id='{ident}';
            COMMIT;
        """)
        return self.personal + '/secrets/' + ident

    def _both_sql(self, sql):
        for database in DATABASES:
            self.fixture._sql(f'\\connect {database}\n' + sql)

    def _same_state(self):
        states = [json.loads(self.fixture._sql(f'\\connect {db}\n' + STATE).stdout) for db in DATABASES]
        reference, candidate = states
        for key in reference:
            assert reference[key] == candidate[key], 'durable Go/Rust mismatch in ' + key
        return reference

    def _effects(self, before, labels, actor):
        after = self._same_state()
        if not labels:
            assert after == before, 'unexpected durable effect of a failed or empty read'
            return
        for key in ('revision', 'audit_count', 'job_count'):
            assert after[key] == before[key] + len(labels), 'wrong change in ' + key
        prev = before['head']
        for label in labels:
            row = self.rows[label]
            details = {'secret_id': row['id'], 'key': row['key'], 'revision': row['revision']}
            audit = [self.people[actor][0], row['project_id'], self.env_names[label], details, '', prev]
            links = [entry for entry in after['audit'] if entry[:-1] == audit]
            assert len(links) == 1, 'audit subject, order, revision or predecessor is incorrect'
            prev = links[0][-1]
            after['audit'].remove(links[0])
            payload = {'project_id': row['project_id'], 'secret_id': row['id'],
                       'revision': row['revision'], 'action': 'secret.read'}
            job = ['vault.event', payload, 'local', 5, 'pending', 0, 0]
            assert job in after['jobs'], 'read job payload or retry policy is incorrect'
            after['jobs'].remove(job)
        assert prev == after['head'], 'read audit chain did not reach the committed head'
        assert before['audit'] == after['audit'] and before['jobs'] == after['jobs'], 'extra read effects'

    def _check_pair(self, path, results, before, status, denial, labels, actor, resolved=None):
        go, rust = results
        kind = 'list' if path.partition('?')[0].endswith('/secrets') else 'individual'
        if go[0] != status or rust[0] != status:
            raise AssertionError(f'{kind} expected {status}, Go {go[0]}, Rust {rust[0]}')
        assert go[1] == rust[1], f'{kind} HTTP {status} JSON differs'
        assert rust[2] == 'no-store', 'Rust returned a cacheable response'
        body = go[1]
        if status != 200:
            assert body == denial, f'{kind} unexpected HTTP {status} error envelope'
        else:
            if kind == 'list':
                assert go[2] == 'no-store', 'unexpected Go list caching policy'
                assert set(body) == {'secrets'} and isinstance(body['secrets'], list)
                rows = body['secrets']
            else:
                assert set(body) == {'secret'}
                rows = [body['secret']]
            assert len(rows) == len(labels), 'wrong number of authorized secrets'
            for row, label in zip(rows, labels):
                expected = self.rows[label]
                value = (resolved or {}).get(label, expected['value'])
                fields = FIELDS if value else FIELDS - {'value'}
                assert set(row) == fields, 'unexpected secret fields'
                for field in ('id', 'project_id', 'key', 'environment_id', 'revision'):
                    assert row[field] == expected[field], 'wrong secret ' + field
                assert row.get('value', '') == value, 'wrong secret value'
                for field in ('created_at', 'updated_at'):
                    assert datetime.fromisoformat(row[field]).tzinfo is not None
        self._effects(before, labels, actor)
        logger.info(f'GET {kind}: Go {status}, Rust {status}, JSON matched, {len(labels)} audit and job pairs')

    def _pair(self, path, headers, status=200, denial=None, labels=(), actor='alice', resolved=None, payload=None):
        before = self._same_state()
        results = [read(port, path, headers, payload) for port in (self.go_port, self.fixture.port)]
        self._check_pair(path, results, before, status, denial, labels, actor, resolved)

    @keyword
    def leased_agent_reads_only_its_current_environment_and_key(self):
        self._pair(self.collection, self.agent, labels=('current',))
        self._pair(self.item, self.agent, labels=('current',))
        self._pair(self.host, self.agent, 404, HIDDEN_SECRET)
        self._pair(self.uat, self.agent, 404, HIDDEN_SECRET)
        self._pair(self.team_list, self.agent, 403, error(403, 'api key not scoped to this project'))
        self._pair(self.personal + '/secrets?environment=uat', self.agent, 403, FORBIDDEN)
        self._both_sql(f"UPDATE secret_leases SET revoked=true WHERE id='{self.lease}';")
        for path in (self.collection, self.item):
            self._pair(path, self.agent, 401, INVALID)

    @keyword
    def both_reads_return_current_values_after_rotation_including_unicode(self):
        self._pair(self.collection, self.owner, labels=ALPHA)
        self._pair(self.item, self.owner, labels=('current',))
        self._pair(self.item.replace(self.rows['current']['id'], self.rows['current']['id'].replace('-', '')),
                   self.owner, labels=('current',))
        self._pair(self.collection + '&environment=uat', self.owner, labels=ALPHA)
        self._pair(self.personal + '/secrets?environment=%61lpha', self.owner, labels=ALPHA)
        self._pair(PROJECTS + '/' + self.project_ids['private'] + '/secrets?environment=uat', self.member)
        self._pair(self.uat + '?environment=alpha', self.owner, labels=('uat',))

    @keyword
    def empty_imported_values_omit_the_value_field(self):
        self._pair(self.team + '/secrets?environment=uat', self.owner, labels=('bytes', 'empty'))
        self._pair(self.team + '/secrets/' + self.rows['empty']['id'], self.owner, labels=('empty',))
        self._pair(self.team + '/secrets/' + self.rows['bytes']['id'], self.owner, labels=('bytes',))

    @keyword
    def list_size_is_bounded_by_go_json_encoding(self):
        self._pair(self.team + '/secrets?environment=prod', self.owner, 400,
                   error(400, 'request was invalid', 'INVALID_INPUT'))

    @keyword
    def only_readable_references_expand_and_failed_resolution_keeps_raw_read_events(self):
        host = self.rows['host']['value']
        url = 'https://' + host + '/db'
        self._pair(self.collection + '&resolve=true', self.owner, labels=ALPHA,
                   resolved={'url': url, 'nested': '|'.join([url, host, host, host])})
        self._pair(self.collection + '&resolve=True', self.owner, labels=ALPHA)
        self._pair(self.collection + '&resolve=true', self.db_key, labels=('host', 'url'), resolved={'url': url})
        self._pair(self.collection, self.url_key, labels=('url',))
        # Go commits the raw List before it checks that references can be resolved.
        self._pair(self.collection + '&resolve=true', self.url_key, 403, FORBIDDEN, ('url',))
        self._pair(self.personal + '/secrets?environment=uat&resolve=true', self.owner, 403,
                   FORBIDDEN, ('uat', 'missing'))
        self._pair(self.url + '?resolve=true', self.url_key, labels=('url',))

    @keyword
    def project_environment_and_key_scopes_filter_before_decryption(self):
        self._pair(self.collection, self.db_key, labels=('host', 'url'))
        self._pair(self.collection, self.empty_key)
        self._pair(self.item, self.db_key, 404, HIDDEN_SECRET)
        self._pair(self.host, self.db_key, labels=('host',))
        self._pair(self.uat, self.all_alpha, 404, HIDDEN_SECRET)
        self._pair(self.item + '?environment=uat', self.all_alpha, 403, FORBIDDEN)
        self._pair(self.item + '?environment=ALPHA', self.all_alpha, labels=('current',))
        self._pair(self.uat, self.any_env, labels=('uat',))
        self._pair(self.personal + '/secrets?environment=uat', self.any_env, labels=('uat',))
        self._pair(self.personal + '/secrets?environment=uat', self.all_alpha, 403, FORBIDDEN)
        self._pair(self.personal + '/secrets?environment=ALPHA', self.all_alpha, 403, FORBIDDEN)
        for path in (self.collection, self.item):
            self._pair(path, self.write_key, 403, FORBIDDEN)
            self._pair(path, {**self.owner, 'X-API-Key': 'invalid-fixture-key'}, 401, INVALID_KEY)
        self._pair(self.collection, {**self.member, **self.db_key}, labels=('host', 'url'))
        self._pair(self.item, {**self.owner, 'X-API-Key': ''}, labels=('current',))
        for path in (self.team_list, self.team_item):
            self._pair(path, self.db_key, 403, error(403, 'api key not scoped to this project'))

    @keyword
    def environment_hints_do_not_replace_database_authority(self):
        collection = self.personal + '/secrets'
        uat = {'environment': 'uat'}
        alpha = {'environment': 'alpha'}
        self._pair(collection, self.all_alpha, 403, FORBIDDEN, payload=uat)
        self._pair(collection, self.all_alpha, 400,
                   error(400, 'environment query parameter is required'), payload=alpha)
        self._pair(self.item, self.all_alpha, 403, FORBIDDEN, payload=uat)
        self._pair(self.uat, self.all_alpha, 404, HIDDEN_SECRET, payload=alpha)
        self._pair(self.collection + '&environment=uat', self.db_key,
                   labels=('host', 'url'), payload=uat)
        self._pair(self.item + '?environment=alpha', self.all_alpha, labels=('current',), payload=uat)

    @keyword
    def invalid_credentials_and_resource_errors_do_not_change_the_chain(self):
        for path in (self.collection, self.item):
            for headers, denial in (({}, MISSING_AUTH), (self.revoked, INVALID), (self.expired, INVALID),
                                    (bearer('invalid-fixture-token'), INVALID)):
                self._pair(path, headers, 401, denial)
            self._pair(path, self.member, 403, LEGACY_DENIAL)
            self._pair(path.replace(self.personal, PROJECTS + '/bad-id'), self.owner, 400,
                       error(400, 'invalid project id'))
            for project in (self.project_ids['deleted'], str(uuid.uuid4())):
                self._pair(path.replace(self.personal, PROJECTS + '/' + project), self.owner, 404, MISSING_PROJECT)
        for suffix in ('', '?environment=', '?environment=&environment=alpha'):
            self._pair(self.personal + '/secrets' + suffix, self.owner, 400,
                       error(400, 'environment query parameter is required'))
        self._pair(self.personal + '/secrets?environment=unknown', self.owner, 404, NOT_FOUND)
        invalid = self.personal + '/secrets/bad-id'
        self._pair(invalid, self.owner, 400, error(400, 'invalid secret id'))
        self._pair(invalid, self.all_alpha, 400, error(400, 'invalid resource id'))
        for path in (self.removed, self.personal + '/secrets/' + str(uuid.uuid4()),
                     self.team_item.replace(self.team, self.personal)):
            self._pair(path, self.owner, 404, HIDDEN_SECRET)
            self._pair(path, self.all_alpha, 404, HIDDEN_SECRET)

    @keyword
    def organization_members_need_editor_or_stronger_access(self):
        member = f"organization_id='{self.org}' AND user_id='{self.people['bob'][0]}'"
        for path in (self.team_list, self.team_item):
            self._pair(path, self.member, 403, LEGACY_DENIAL)
        try:
            for role in ('editor', 'promoter', 'admin'):
                self._both_sql(f"UPDATE organization_members SET role='{role}' WHERE {member};")
                for path in (self.team_list, self.team_item):
                    self._pair(path, self.member, labels=('team',), actor='bob')
            self._both_sql(f'UPDATE member_authority_state SET active=false WHERE {member};')
            self._pair(self.team_list, self.member, 403, FORBIDDEN)
            self._pair(self.team_item, self.member, 404, HIDDEN_SECRET)
        finally:
            self._both_sql(f"UPDATE organization_members SET role='viewer' WHERE {member};"
                           f"UPDATE member_authority_state SET active=true WHERE {member};")

    @keyword
    def scoped_reads_skip_damaged_rows_and_authorized_failures_roll_back(self):
        prod = self.personal + '/secrets?environment=prod'
        self._pair(prod, self.prod_key, labels=('prod',))
        self._pair(self.bad, self.prod_key, 404, HIDDEN_SECRET)
        self._pair(self.bad, self.owner, 500, INTERNAL)
        self._pair(prod, self.owner, 500, INTERNAL)
        self._pair(prod, self.prod_key, labels=('prod',))

    @keyword
    def injected_event_failures_abort_the_read_and_recover(self):
        # Fail on the final item. A partial list or a partially committed
        # sequence of audit events would disagree with the pre-read state.
        ident = self.rows['current']['id']
        for table, action, field in [('audit_log', 'action', 'details'),
                                     ('outbox_jobs', "payload->>'action'", 'payload')]:
            self._both_sql(f"ALTER TABLE {table} ADD CONSTRAINT reject_fixture_read "
                           f"CHECK ({action} IS DISTINCT FROM 'secret.read' OR "
                           f"{field}->>'secret_id' IS DISTINCT FROM '{ident}') NOT VALID;")
            try:
                self._pair(self.collection, self.owner, 500, INTERNAL)
                self._pair(self.item, self.owner, 500, INTERNAL)
            finally:
                self._both_sql(f'ALTER TABLE {table} DROP CONSTRAINT reject_fixture_read;')
            self._pair(self.item, self.owner, labels=('current',))

    def _queued_read(self, db, port, path, headers, actor=None, change='', *, expiring_key=None):
        # Observe a real wait before modifying authority. No fixed sleep
        # decides whether the admission middleware has completed.
        f = self.fixture
        marker = 'current_' + uuid.uuid4().hex
        args = [f._pg('psql'), '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', str(f.root),
                '-p', str(f.pg_port), '-U', 'fixture_admin', '-d', db]

        def observe(waiting, expired=None):
            clock_check = ''
            if expired is not None:
                clock_check = (f"AND EXISTS (SELECT 1 FROM api_keys WHERE id='{expiring_key}' "
                               f"AND (clock_timestamp() >= expires_at) = {expired})")
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                value = f._sql(f"""\\connect {db}
                    SELECT EXISTS (
                        SELECT 1 FROM pg_stat_activity a WHERE a.application_name='{marker}'
                        AND a.state='idle in transaction' AND
                        EXISTS (SELECT 1 FROM pg_stat_activity b WHERE a.pid=ANY(pg_blocking_pids(b.pid)))
                            = {waiting}
                        {clock_check}
                    );
                """)
                if value.stdout.strip() == 't':
                    return
                time.sleep(0.05 if expired else 0.01)
            raise AssertionError('failed to establish the requested authority lock state')

        with ThreadPoolExecutor(max_workers=1) as clients, subprocess.Popen(
            args, cwd=f.root, env=f.env, stdin=subprocess.PIPE, text=True,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        ) as locker:
            try:
                target = "audit_chain_head WHERE id=1" if expiring_key else f"users WHERE id='{actor}'"
                locker.stdin.write(f"BEGIN; SET LOCAL application_name='{marker}'; "
                                   "SET LOCAL idle_in_transaction_session_timeout='6s'; "
                                   f"SELECT id FROM {target} FOR UPDATE;\n")
                locker.stdin.flush()
                observe(False)
                if expiring_key:
                    # Arm each clone separately after taking the head lock. A
                    # separate connection commits this change before admission.
                    f._sql(f"\\connect {db}\nUPDATE api_keys SET expires_at=clock_timestamp() "
                           f"+ interval '1 second' WHERE id='{expiring_key}';")
                pending = clients.submit(read, port, path, headers)
                if expiring_key:
                    observe(True, expired=False)
                    observe(True, expired=True)
                else:
                    observe(True)
                locker.stdin.write(change + '; COMMIT;\n')
            finally:
                locker.stdin.close()
                locker.wait(timeout=5)
            assert locker.returncode == 0, 'fixture authority transaction failed'
            return pending.result(timeout=8)

    def _blocked_pair(self, path, headers, change, status, denial, actor='alice'):
        before = self._same_state()
        results = [self._queued_read(db, port, path, headers, self.people[actor][0], change)
                   for db, port in zip(DATABASES, (self.go_port, self.fixture.port))]
        self._check_pair(path, results, before, status, denial, (), actor)
        logger.info('Both implementations waited on the subject lock before the authority change.')

    @keyword
    def queued_reads_recheck_revoked_sessions_and_downgraded_roles(self):
        member = f"organization_id='{self.org}' AND user_id='{self.people['bob'][0]}'"
        for index, (path, team_path, status, denial) in enumerate([
            (self.collection, self.team_list, 403, FORBIDDEN),
            (self.item, self.team_item, 404, HIDDEN_SECRET),
        ]):
            token = self.waiting[index]
            change = f"UPDATE session_tokens SET revoked=true WHERE id='{session_id(token)}'"
            self._blocked_pair(path, bearer(token), change, status, denial)
            self._pair(path, bearer(token), 401, INVALID)
            self._both_sql(f"UPDATE organization_members SET role='editor' WHERE {member};")
            try:
                change = f"UPDATE organization_members SET role='viewer' WHERE {member}"
                self._blocked_pair(team_path, self.member, change, status, denial, actor='bob')
                self._pair(team_path, self.member, 403, LEGACY_DENIAL)
            finally:
                self._both_sql(f"UPDATE organization_members SET role='viewer' WHERE {member};")

    @keyword
    def queued_reads_recheck_removed_and_narrowed_api_keys(self):
        for (key_id, headers), path, denial in zip(self.queued_keys, (self.collection, self.item),
                                                   (NOT_FOUND, HIDDEN_SECRET)):
            self._blocked_pair(path, headers, f"DELETE FROM api_keys WHERE id='{key_id}'", 404, denial)
            self._pair(path, headers, 401, INVALID_KEY)
        key_id, headers = self.queued_keys[2]
        change = f"UPDATE api_keys SET scopes=ARRAY['read:DB_*'] WHERE id='{key_id}'"
        self._blocked_pair(self.item, headers, change, 404, HIDDEN_SECRET)
        self._pair(self.collection, headers, labels=('host', 'url'))

    def _refuse_startup(self, expected=None, **changes):
        f = self.fixture
        env = {**f.env, **self.env, 'KEEPSAVE_RUST_LISTEN': '127.0.0.1:0',
               'KEEPSAVE_RUST_DATABASE_URL': f._database_url('parity_reader'), **changes}
        try:
            result = subprocess.run([str(f.binary)], env=env, cwd=f.root, timeout=10,
                                    stdin=subprocess.DEVNULL, capture_output=True)
        except subprocess.TimeoutExpired:
            raise AssertionError('unsafe configuration started a listener') from None
        assert result.returncode > 0 and b'LISTENING' not in result.stdout, 'unsafe configuration accepted'
        if expected:
            assert expected.encode() in result.stderr, 'unexpected startup refusal reason'
        assert self.master not in result.stderr + result.stdout, 'startup exposed key material'

    @keyword
    def secret_reader_exposes_no_additional_operations(self):
        f = self.fixture
        before = self._same_state()
        self._refuse_startup('secret reads require project metadata', KEEPSAVE_RUST_PROJECT_METADATA='0')
        self._refuse_startup(KEEPSAVE_RUST_SECRET_READS='true')
        self._refuse_startup(KEEPSAVE_RUST_SECRET_DATABASE_URL=f._database_url('parity_reader'))
        self._refuse_startup(KEEPSAVE_RUST_SECRET_DATABASE_URL=f._database_url('fixture_admin'))
        self._refuse_startup(KEEPSAVE_RUST_SECRET_DATABASE_URL=f._database_url('parity_vault').replace(
            '/postgres?', '/go_reference?'))
        for method, path in [('POST', self.personal + '/secrets'), ('PUT', self.item),
                             ('DELETE', self.item), ('POST', self.personal + '/secrets/batch'),
                             ('GET', self.item + '/versions/1'), ('POST', self.item + '/versions/1/restore')]:
            assert f._request(path, method, self.owner)[0] == 404, 'unexpected Rust vault operation'
        self._effects(before, (), 'alice')

    @keyword
    def secret_reads_require_a_private_matching_master_key(self):
        f = self.fixture
        before = self._same_state()
        bad = f.root / 'wrong.master'
        self._refuse_startup(KEEPSAVE_RUST_MASTER_KEY_FILE=str(bad))
        bad.symlink_to(self.key_file)
        try:
            self._refuse_startup(KEEPSAVE_RUST_MASTER_KEY_FILE=str(bad))
        finally:
            bad.unlink()
        for data, mode in [(self.master, 0o644), (secrets.token_bytes(31), 0o600),
                           (secrets.token_bytes(32), 0o600)]:
            with os.fdopen(os.open(bad, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600), 'wb') as file:
                file.write(data)
            bad.chmod(mode)
            try:
                self._refuse_startup(KEEPSAVE_RUST_MASTER_KEY_FILE=str(bad))
            finally:
                bad.unlink()
        self._effects(before, (), 'alice')

    @keyword
    def reader_and_vault_permissions_are_separate_and_fail_closed(self):
        f = self.fixture
        for role in ('parity_reader', 'parity_vault'):
            result = f._sql("""
                SELECT EXISTS (
                    SELECT 1 FROM (VALUES
                        ('api_keys','hashed_key'), ('users','password_hash'),
                        ('jwt_keys','private_key_encrypted'), ('projects','encrypted_dek'),
                        ('vault_keys','encrypted_key'), ('vault_keys','nonce'),
                        ('secrets','encrypted_value'), ('secrets','value_nonce'),
                        ('vault_revisions','encrypted_value'), ('vault_revisions','nonce'),
                        ('secret_versions','encrypted_value')
                    ) AS private(tbl,col) WHERE has_column_privilege(current_user,tbl,col,'SELECT')
                ), EXISTS (
                    SELECT 1 FROM pg_catalog.pg_class c
                    WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p')
                      AND c.relname <> 'audit_chain_head'
                      AND (has_any_column_privilege(current_user,c.oid,'INSERT,UPDATE')
                           OR has_table_privilege(current_user,c.oid,'DELETE,TRUNCATE,TRIGGER'))
                ), has_schema_privilege('keepsave_secret','USAGE');
            """, role=role)
            expected = 'f|f|t' if role == 'parity_vault' else 'f|f|f'
            assert result.stdout.strip() == expected, 'unexpected vault or reader authority'
        # Confirm the dedicated view exposes only the live revision after
        # rotation and no tombstone. Never select ciphertext into Robot.
        current = self.rows['current']['id']
        removed = self.rows['removed']['id']
        result = f._sql(f"""
            SELECT count(*), min(revision),
                   has_column_privilege(current_user,'session_tokens','token_hash','SELECT')
            FROM keepsave_secret.current_values WHERE secret_id IN ('{current}', '{removed}');
        """, role='parity_vault')
        assert result.stdout.strip() == '1|3|f', 'vault role can access stale or private material'
        denied = f._sql('SELECT 1 FROM keepsave_secret.current_values LIMIT 1;',
                        role='parity_reader', check=False)
        assert denied.returncode and 'permission denied' in denied.stderr, 'metadata role sees value view'
        f._sql('CREATE ROLE extra_vault NOLOGIN; GRANT extra_vault TO parity_vault;')
        missing = ('SELECT ON keepsave_secret.current_values',
                   'EXECUTE ON FUNCTION keepsave_secret.current_session(uuid,uuid,text,timestamptz)',
                   'EXECUTE ON FUNCTION keepsave_secret.lock_agent(uuid,uuid,uuid,uuid,text)',
                   'INSERT ON keepsave_secret.audit_entries', 'INSERT ON keepsave_secret.vault_jobs')
        excessive = ('SELECT (encrypted_value) ON public.vault_revisions',
                     'SELECT (encrypted_key) ON public.vault_keys', 'UPDATE (key) ON public.secrets')
        for grant in (*missing, *excessive):
            role = 'parity_vault' if grant in missing else 'extra_vault'
            add, remove = f'GRANT {grant} TO {role};', f'REVOKE {grant} FROM {role};'
            f._sql(remove if grant in missing else add)
            try:
                f._json('/healthz', 200)
                body, _ = f._json('/readyz', 503)
                assert body == {'status': 'unavailable', 'database': 'connected', 'secret_reads': 'unavailable'}
                self._refuse_startup('secret read privileges are invalid')
            finally:
                f._sql(add if grant in missing else remove)
            f._json('/readyz', 200)
        self._pair(self.item, self.owner, labels=('current',))

    @keyword
    def database_loss_does_not_serve_cached_plaintext(self):
        before = self._same_state()
        f = self.fixture
        f._stop(f.database, signal.SIGINT)
        unavailable = error(503, 'service temporarily unavailable', 'SERVICE_UNAVAILABLE')
        try:
            for path in (self.collection, self.item):
                for headers, status, denial in [(self.owner, 503, unavailable), (self.all_alpha, 401, INVALID_KEY)]:
                    for name, port in [('Go', self.go_port), ('Rust', f.port)]:
                        code, body, _ = read(port, path, headers)
                        assert code == status and body == denial, f'{name} wrong outage response (HTTP {code})'
                    kind = 'list' if path == self.collection else 'individual'
                    logger.info(f'GET {kind}: Go {status}, Rust {status}, JSON matched, database unavailable')
        finally:
            f._start_database()
        f._json('/readyz', 200)
        self._effects(before, (), 'alice')
        self._pair(self.collection, self.owner, labels=ALPHA)
        self._pair(self.item, self.all_alpha, labels=('current',))

    @keyword
    def collection_rechecks_key_expiry_between_rows(self):
        # DB_HOST sorts first. It passes the read check before secret.read
        # waits on the audit head. DB_URL is considered only after expiry.
        key_id, headers = self.expiring_key
        before = self._same_state()
        results = [self._queued_read(db, port, self.collection, headers, expiring_key=key_id)
                   for db, port in zip(DATABASES, (self.go_port, self.fixture.port))]
        self._check_pair(self.collection, results, before, 200, None, ('host',), 'alice')
        logger.info('Both lists waited on the audit head before and after key expiry.')
        self._pair(self.collection, headers, 401, error(401, 'api key expired'))

    @keyword
    def concurrent_go_and_rust_reads_share_one_audit_head(self):
        # Two identical lists have a deterministic event order regardless of
        # which server wins the project lock. Compare against serial Go.
        before = self._same_state()
        serial = [read(self.go_port, self.collection, self.db_key) for _ in range(2)]
        assert all(code == 200 for code, _, _ in serial)
        self._stop_go()
        try:
            self._start_go('postgres')
            with ThreadPoolExecutor(max_workers=2) as clients:
                pending = [clients.submit(read, port, self.collection, self.db_key)
                           for port in (self.go_port, self.fixture.port)]
                actual = [response.result(timeout=10) for response in pending]
            assert actual == serial, 'concurrent lists diverged from the serial Go responses'
        finally:
            self._stop_go()
            self._start_go('go_reference')
        self._effects(before, ('host', 'url', 'host', 'url'), 'alice')
        logger.info('Two concurrent lists shared a database and matched four serial Go audit links and jobs.')
