"""Batch and historical value parity on isolated Go-seeded vault copies.

Requests, secret names, values, credentials and returned rows stay in Python.
Only the operation, status and number of verified receipts reach Robot.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime
from pathlib import Path
import http.client
import json
import signal
import subprocess
import time
import uuid

from robot.api import logger
from robot.api.deco import keyword, library

from AuthParity import INVALID, PROJECTS, bearer, session_id
from MetadataParity import FORBIDDEN, HIDDEN_SECRET, MISSING_AUTH, MISSING_PROJECT, NOT_FOUND, error
from SecretReadParity import (
    DATABASES, FIELDS, INTERNAL, INVALID_KEY, LEGACY_DENIAL, SecretReadParity, read,
)

INVALID_INPUT = error(400, 'request was invalid', 'INVALID_INPUT')
WRONG_PROJECT = error(403, 'api key not scoped to this project')
EXPIRED_KEY = error(401, 'api key expired')
GRANT = 'EXECUTE ON FUNCTION keepsave_secret.read_revision(uuid,uuid,bigint)'
PRIVILEGE_ERROR = 'secret read privileges are invalid'
BATCH = 'POST batch'
VERSION = 'GET historical'


def batch_body(keys, environment='alpha'):
    return json.dumps({'environment': environment, 'keys': keys}).encode()


def post_batch(port, path, headers, payload):
    with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=8)) as conn:
        conn.request('POST', path, body=payload, headers={
            'User-Agent': 'KeepSave-Robot-Parity', 'Content-Type': 'application/json', **headers})
        response = conn.getresponse()
        assert response.headers.get_content_type() == 'application/json', 'expected batch JSON'
        raw = response.read((4 << 20) + 1)
        assert len(raw) <= 4 << 20, 'batch response exceeds fixture limit'
        return response.status, json.loads(raw), response.getheader('Cache-Control')


@library(scope='SUITE')
class BatchHistoryParity(SecretReadParity):
    def _seed_values(self):
        super()._seed_values()
        self.batch_path = self.personal + '/secrets/batch'
        self.team_batch = self.team + '/secrets/batch'
        self.first = self.item + '/versions/1'
        self.team_first = self.team_item + '/versions/1'
        self.rows['original'] = {**self.rows['current'], 'revision': 1, 'value': self.canary + '-old'}
        self.rows['updated'] = {**self.rows['current'], 'revision': 2}
        self.env_names.update(original='alpha', updated='alpha')
        self.changed_scope = self._key('read:DB_*')
        expired_id, self.expired_key = self._key('read')
        self.fixture._sql(f"UPDATE api_keys SET expires_at=now()-interval '1 minute' WHERE id='{expired_id}';")

        # The Go JSON encoder uses six bytes per '<'. This record alone
        # fits. Missing-key names push the complete envelope over 4 MiB.
        value = '<' * 698_000
        result = self._go('POST', self.team + '/env-import', 200, self.owner, {
            'environment': 'prod', 'content': 'NEAR_LIMIT=' + value, 'overwrite': False,
        })['result']
        assert result['created'] == ['NEAR_LIMIT'], 'unexpected boundary import result'
        project = self.project_ids['assigned']
        fields = self.fixture._sql(f"""
            SELECT s.id, s.environment_id, e.revision FROM secrets s
            JOIN vault_entries e ON e.project_id=s.project_id AND e.secret_id=s.id
            WHERE s.project_id='{project}' AND s.key='NEAR_LIMIT';
        """).stdout.strip().split('|')
        self.rows['near'] = {'id': str(uuid.UUID(fields[0])), 'environment_id': str(uuid.UUID(fields[1])),
                             'project_id': project, 'key': 'NEAR_LIMIT', 'revision': int(fields[2]), 'value': value}
        self.env_names['near'] = 'prod'
        self._seed_full_batch(project)

    def _seed_full_batch(self, project):
        # Use a single Go import. The independent expected records need
        # identifiers and revisions only, never ciphertext or key material.
        names = [f'BATCH_{index:03d}' for index in range(100)]
        body = '\n'.join(f'{key}={self.canary}-{key}' for key in names)
        result = self._go('POST', self.team + '/env-import', 200, self.owner, {
            'environment': 'uat', 'content': body, 'overwrite': False,
        })['result']
        assert sorted(result['created']) == names, 'full batch fixture import failed'
        records = self.fixture._sql(f"""
            SELECT v.secret_key, v.secret_id, v.environment_id, v.revision
            FROM vault_entries v JOIN environments e ON e.id=v.environment_id
            WHERE v.project_id='{project}' AND e.name='uat' AND NOT v.deleted
              AND v.secret_key ~ '^BATCH_[0-9]{{3}}$' ORDER BY v.secret_key;
        """).stdout.splitlines()
        assert len(records) == len(names)
        for record in records:
            name, ident, environment, revision = record.split('|')
            self.rows[name] = {'id': str(uuid.UUID(ident)), 'environment_id': str(uuid.UUID(environment)),
                               'project_id': project, 'key': name, 'revision': int(revision),
                               'value': self.canary + '-' + name}
            self.env_names[name] = 'uat'
        self.full_batch = names[1::2] + names[::2]

    def _start_profile(self, batch, historical):
        self.env.update(KEEPSAVE_RUST_BATCH_READS=str(int(batch)),
                        KEEPSAVE_RUST_HISTORICAL_READS=str(int(historical)))
        self.fixture._start_rust_api('parity_reader', self.env)
        self.fixture._json('/readyz', 200)

    @keyword
    def start_batch_history_stack(self):
        self.start_secret_read_stack()
        f = self.fixture
        self._assert_disabled('POST', self.batch_path)
        self._assert_disabled('GET', self.first)
        for flag in ('KEEPSAVE_RUST_BATCH_READS', 'KEEPSAVE_RUST_HISTORICAL_READS'):
            self._refuse_startup('Rust feature flags must be 0 or 1', **{flag: 'true'})
            self._refuse_startup('batch and historical reads require secret reads',
                                 KEEPSAVE_RUST_SECRET_READS='0', **{flag: '1'})
        f.stop_public_api()

        self._start_profile(True, False)
        self._assert_disabled('GET', self.first)
        self._batch(['TEST_KEY'], labels=('current',))
        self._refuse_startup(PRIVILEGE_ERROR, KEEPSAVE_RUST_HISTORICAL_READS='1')
        f.stop_public_api()

        grants = Path(__file__).resolve().parents[1] / 'sql/historical-read-grants.sql'
        f._sql("\\set vault parity_vault\n" + grants.read_text())
        self._refuse_startup(PRIVILEGE_ERROR, KEEPSAVE_RUST_HISTORICAL_READS='0')
        self._start_profile(False, True)
        self._assert_disabled('POST', self.batch_path)
        self._version(self.first, 'original')
        f.stop_public_api()

        # Revert the extra DB authority before testing the original profile.
        f._sql(f'REVOKE {GRANT} FROM parity_vault;')
        self._start_profile(False, False)
        self._assert_disabled('GET', self.first)
        self._assert_disabled('POST', self.batch_path)
        self._pair(self.item, self.owner, labels=('current',))
        f.stop_public_api()
        f._sql(f'GRANT {GRANT} TO parity_vault;')
        self._start_profile(True, True)

    def _assert_disabled(self, method, path):
        assert self.fixture._request(path, method, self.owner)[0] == 404, 'unselected operation exposed'

    def _record(self, row, label, historical):
        expected = self.rows[label]
        fields = FIELDS if expected['value'] else FIELDS - {'value'}
        if historical:
            fields = fields | {'environment', 'deleted'}
            assert row['environment'] == self.env_names[label] and row['deleted'] is False
        assert set(row) == fields, 'unexpected record projection'
        for field in ('id', 'project_id', 'environment_id', 'key', 'revision'):
            assert row[field] == expected[field], 'wrong record field ' + field
        assert row.get('value', '') == expected['value'], 'wrong secret value or version'
        for field in ('created_at', 'updated_at'):
            assert datetime.fromisoformat(row[field]).tzinfo is not None

    def _check(self, operation, before, results, labels, missing=(), denial=None, actor='alice'):
        go, rust = results
        status = denial['error']['code'] if denial else 200
        if go[0] != status or rust[0] != status:
            raise AssertionError(f'{operation} expected {status}, Go {go[0]}, Rust {rust[0]}')
        assert go[1] == rust[1], f'{operation} HTTP {status} JSON differs'
        assert rust[2] == 'no-store', 'Rust returned a cacheable response'
        body = go[1]
        if denial:
            assert body == denial, f'{operation} returned unexpected HTTP {status} error'
            assert not labels
        elif operation == BATCH:
            assert go[2] == 'no-store', 'Go batch returned a cacheable response'
            assert set(body) == {'secrets', 'missing_keys'} and isinstance(body['secrets'], list)
            assert body['missing_keys'] == list(missing), 'incorrect missing-key selection or order'
            assert len(body['secrets']) == len(labels), 'wrong batch row count'
            for row, label in zip(body['secrets'], labels):
                self._record(row, label, False)
        else:
            self._record(body, labels[0], True)
        self._effects(before, labels, actor)
        logger.info(f'{operation}: Go {status}, Rust {status}, JSON matched, {len(labels)} audit and job pairs')

    def _batch(self, keys, labels=(), missing=(), *, env='alpha', headers=None,
               path=None, denial=None, actor='alice', raw=None):
        before = self._same_state()
        payload = batch_body(keys, env) if raw is None else raw
        results = [post_batch(port, path or self.batch_path, self.owner if headers is None else headers, payload)
                   for port in (self.go_port, self.fixture.port)]
        self._check(BATCH, before, results, labels, missing, denial, actor)

    def _version(self, path, label=None, *, headers=None, denial=None, actor='alice'):
        before = self._same_state()
        results = [read(port, path, self.owner if headers is None else headers)
                   for port in (self.go_port, self.fixture.port)]
        self._check(VERSION, before, results, (label,) if label else (), denial=denial, actor=actor)

    @keyword
    def agents_can_batch_only_leased_rows_and_cannot_read_history(self):
        self._batch(['DB_HOST', 'TEST_KEY', 'TEST_KEY', 'ABSENT'], ('current',),
                    ('DB_HOST', 'ABSENT'), headers=self.agent)
        self._batch(['TEST_KEY'], env='uat', headers=self.agent, denial=FORBIDDEN)
        self._batch(['TEAM_KEY'], path=self.team_batch, headers=self.agent, denial=WRONG_PROJECT)
        self._version(self.first, headers=self.agent,
                      denial=error(403, 'agent token not permitted for this operation'))
        self._both_sql(f"UPDATE secret_leases SET revoked=true WHERE id='{self.lease}';")
        self._batch(['TEST_KEY'], headers=self.agent, denial=INVALID)
        self._version(self.first, headers=self.agent, denial=INVALID)

    @keyword
    def canonical_redirects_and_the_existing_get_by_id_are_preserved(self):
        # Gin matches GET /batch as a secret id. A static POST must not
        # suppress the existing authentication and malformed-id responses.
        self._pair(self.batch_path, {}, 401, MISSING_AUTH)
        self._pair(self.batch_path, self.owner, 400, error(400, 'invalid secret id'))
        self._pair(self.batch_path, self.all_alpha, 400, error(400, 'invalid resource id'))
        before = self._same_state()
        suffix = '?environment=alpha'
        for method, path, status in [('POST', self.batch_path, 307), ('GET', self.first, 301)]:
            data = batch_body(['TEST_KEY']) if method == 'POST' else None
            for port in (self.go_port, self.fixture.port):
                with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=8)) as conn:
                    conn.request(method, path + '/' + suffix, body=data,
                                 headers={'Content-Type': 'application/json', **self.owner})
                    response = conn.getresponse()
                    assert response.status == status, 'unexpected canonical status'
                    assert response.getheader('Location') == path + suffix, 'canonical target differs'
                    response.close()
            logger.info(f'{method} trailing slash: Go and Rust matched HTTP {status} and target')
        self._effects(before, (), 'alice')

    @keyword
    def batches_deduplicate_in_request_order_and_report_missing_keys(self):
        self._batch(['NESTED', 'ABSENT', 'DB_HOST', 'NESTED', 'REMOVED', 'TEST_KEY', 'ABSENT', 'DB_URL'],
                    ('nested', 'host', 'current', 'url'), ('ABSENT', 'REMOVED'))
        self._batch(['MISSING', 'missing', 'MISSING'], missing=('MISSING', 'missing'))
        self._batch(['UNKNOWN', 'TEST_KEY'], ('missing', 'uat'), env='uat')
        self._batch(['EMPTY', 'BYTE_CHECK'], ('empty', 'bytes'), env='uat', path=self.team_batch)
        self._batch(['DB_URL', 'DB_HOST'], ('url', 'host'), path=self.batch_path + '?resolve=true')

    @keyword
    def one_hundred_unique_secrets_keep_order_and_one_read_receipt_each(self):
        self._batch(self.full_batch, self.full_batch, env='uat', path=self.team_batch)
        self._batch(self.full_batch + ['EXTRA'], env='uat', path=self.team_batch, denial=INVALID_INPUT)

    @keyword
    def batches_enforce_key_count_name_and_body_limits(self):
        self._batch(['TEST_KEY'] * 100, ('current',))
        self._batch(['TEST_KEY'] * 101, denial=INVALID_INPUT)
        self._batch(['ก' * 85, 'x' * 255], missing=('ก' * 85, 'x' * 255))
        for key in ('', 'x' * 256, 'ก' * 86, 'BAD=KEY', 'two words', 'tab\tkey', 'nul\x00', 'a\u2003b'):
            self._batch(['TEST_KEY', key], denial=INVALID_INPUT)
        for keys in ([], None, 'TEST_KEY', [None], [False], [42], [{}]):
            self._batch(keys, denial=INVALID_INPUT)
        for env in ('', 'ALPHA', 'outside', None, False):
            self._batch(['TEST_KEY'], env=env, denial=INVALID_INPUT)
        for body in (b'', b'{', b'null', b'[]', b'{}', b'{"keys":["TEST_KEY"]}', b'{"environment":"alpha"}'):
            self._batch([], raw=body, denial=INVALID_INPUT)
        self._batch([], raw=b'{"padding":"' + b'x' * (1 << 20) + b'","environment":"alpha","keys":["TEST_KEY"]}',
                    denial=INVALID_INPUT)

    @keyword
    def duplicate_batch_fields_preserve_go_decoding(self):
        repeated = b'{"environment":"alpha","keys":["TEST_KEY"],"KEYS":[null]}'
        self._batch([], ('current',), raw=repeated)
        self._batch([], missing=('TEST_KEY',), raw=repeated, headers=self.db_key)
        self._batch([], ('host', 'url'), raw=(
            b'{"Environment":"uat","environment":"alpha","keys":["DB_HOST","TEST_KEY"],'
            b'"keys":[null,"DB_URL"]}'))
        for reset in (b'null', b'[]'):
            self._batch([], denial=INVALID_INPUT, raw=(
                b'{"environment":"alpha","keys":["TEST_KEY"],"keys":' + reset + b',"keys":[null]}'))
        self._batch([], ('host',), raw=(
            b'{"Environment":"alpha","environment":null,"keys":["DB_HOST"],"extra":{}}'))

    @keyword
    def go_json_simple_fold_preserves_the_selected_key(self):
        body = '{"environment":"alpha","keys":["DB_HOST"],"Keyſ":["TEST_KEY"]}'.encode()
        self._batch([], ('current',), raw=body)
        self._batch([], missing=('TEST_KEY',), raw=body, headers=self.db_key)

    @keyword
    def the_serialized_batch_limit_includes_missing_names(self):
        self._batch(['BIG'], env='prod', path=self.team_batch, denial=INVALID_INPUT)
        self._batch(['NEAR_LIMIT'], ('near',), env='prod', path=self.team_batch)
        names = ['<' * 240 + str(i) for i in range(8)]
        self._batch(['NEAR_LIMIT', *names], env='prod', path=self.team_batch, denial=INVALID_INPUT)

    @keyword
    def api_keys_mask_unreadable_batch_names_and_hide_unreadable_history(self):
        self._batch(['ABSENT', 'TEST_KEY', 'DB_URL', 'DB_HOST', 'TEST_KEY'], ('url', 'host'),
                    ('ABSENT', 'TEST_KEY'), headers=self.db_key)
        self._batch(['DB_HOST', 'DB_URL'], missing=('DB_HOST', 'DB_URL'), headers=self.empty_key)
        self._batch(['TEST_KEY'], ('uat',), env='uat', headers=self.any_env)
        self._version(self.first, 'original', headers=self.all_alpha)
        self._version(self.url + '/versions/1', 'url', headers=self.url_key)
        self._version(self.first, headers=self.db_key, denial=HIDDEN_SECRET)
        self._version(self.uat + '/versions/1', headers=self.all_alpha, denial=HIDDEN_SECRET)
        self._version(self.uat + '/versions/1', 'uat', headers=self.any_env)
        self._version(self.first + '?environment=uat', headers=self.all_alpha, denial=FORBIDDEN)
        self._batch(['TEST_KEY'], env='uat', headers=self.all_alpha, denial=FORBIDDEN)
        self._batch(['TEST_KEY'], path=self.batch_path + '?environment=alpha', env='uat',
                    headers=self.all_alpha, denial=FORBIDDEN)
        self._batch(['TEST_KEY'], path=self.batch_path + '?environment=uat', env='alpha',
                    headers=self.all_alpha, denial=FORBIDDEN)
        self._batch(['TEAM_KEY'], path=self.team_batch, headers=self.all_alpha, denial=WRONG_PROJECT)
        self._version(self.team_first, headers=self.all_alpha, denial=WRONG_PROJECT)

    @keyword
    def both_routes_preserve_credential_precedence_and_reject_stale_authority(self):
        for headers, denial in [
            ({}, MISSING_AUTH), (self.revoked, INVALID), (self.expired, INVALID),
            (self.member, LEGACY_DENIAL), (self.expired_key, EXPIRED_KEY),
            (self.write_key, FORBIDDEN), (bearer('invalid-fixture-token'), INVALID),
            ({**self.owner, 'X-API-Key': 'invalid-fixture-key'}, INVALID_KEY),
        ]:
            self._batch(['TEST_KEY'], headers=headers, denial=denial)
            self._version(self.first, headers=headers, denial=denial)
        for headers in ({**self.owner, 'X-API-Key': ''}, {**self.member, **self.all_alpha}):
            self._batch(['TEST_KEY'], ('current',), headers=headers)
            self._version(self.first, 'original', headers=headers)
        self._batch([], raw=b'{', headers={}, denial=MISSING_AUTH)
        self._batch([], raw=b'{', headers=self.write_key, denial=FORBIDDEN)
        for project, denial in [(self.project_ids['deleted'], MISSING_PROJECT),
                                ('invalid', error(400, 'invalid project id'))]:
            self._batch(['TEST_KEY'], path=PROJECTS + '/' + project + '/secrets/batch', denial=denial)
            self._version(self.first.replace(self.personal, PROJECTS + '/' + project), denial=denial)

    @keyword
    def historical_values_use_the_requested_revision_and_its_retained_key(self):
        for version, label in [('1', 'original'), ('2', 'updated'), ('3', 'current'),
                               ('0001', 'original'), ('+2', 'updated')]:
            self._version(self.item + '/versions/' + version, label)
        self._version(self.first.replace(self.rows['current']['id'], self.rows['current']['id'].replace('-', '')),
                      'original')
        for label in ('empty', 'bytes'):
            self._version(self.team + '/secrets/' + self.rows[label]['id'] + '/versions/1', label)
        self._batch(['TEST_KEY'], ('current',))

    @keyword
    def tombstones_unknown_ids_and_invalid_versions_keep_distinct_errors(self):
        for version in ('0', '-1', 'bad', '1.5', '9223372036854775808'):
            self._version(self.item + '/versions/' + version, denial=error(400, 'invalid version number'))
        for version in ('4', '9223372036854775807'):
            self._version(self.item + '/versions/' + version, denial=NOT_FOUND)
        malformed = self.personal + '/secrets/bad-id/versions/1'
        self._version(malformed, denial=error(400, 'invalid secret ID'))
        self._version(malformed, headers=self.all_alpha, denial=error(400, 'invalid resource id'))
        for path in (self.removed + '/versions/1', self.removed + '/versions/2',
                     self.team_first.replace(self.team, self.personal),
                     self.personal + '/secrets/' + str(uuid.uuid4()) + '/versions/1'):
            self._version(path, denial=NOT_FOUND)
            self._version(path, headers=self.all_alpha, denial=HIDDEN_SECRET)
        self._batch(['REMOVED'], missing=('REMOVED',))

    @keyword
    def current_organization_roles_control_both_reads(self):
        member = f"organization_id='{self.org}' AND user_id='{self.people['bob'][0]}'"
        self._batch(['TEAM_KEY'], path=self.team_batch, headers=self.member, denial=LEGACY_DENIAL)
        self._version(self.team_first, headers=self.member, denial=LEGACY_DENIAL)
        try:
            for role in ('editor', 'promoter', 'admin'):
                self._both_sql(f"UPDATE organization_members SET role='{role}' WHERE {member};")
                self._batch(['TEAM_KEY'], ('team',), path=self.team_batch, headers=self.member, actor='bob')
                self._version(self.team_first, 'team', headers=self.member, actor='bob')
            self._both_sql(f'UPDATE member_authority_state SET active=false WHERE {member};')
            self._batch(['TEAM_KEY'], path=self.team_batch, headers=self.member, denial=FORBIDDEN)
            self._version(self.team_first, headers=self.member, denial=FORBIDDEN)
        finally:
            self._both_sql(f"UPDATE organization_members SET role='viewer' WHERE {member};"
                           f"UPDATE member_authority_state SET active=true WHERE {member};")

    @keyword
    def decryption_and_event_failures_cannot_release_partial_values(self):
        self._batch(['ALLOWED', 'Z_DAMAGED'], ('prod',), ('Z_DAMAGED',), env='prod', headers=self.prod_key)
        self._version(self.bad + '/versions/1', headers=self.prod_key, denial=HIDDEN_SECRET)
        self._batch(['ALLOWED', 'Z_DAMAGED'], env='prod', denial=INTERNAL)
        self._version(self.bad + '/versions/1', denial=INTERNAL)
        self._batch(['TEST_KEY'], ('current',))
        ident = self.rows['current']['id']
        for table, action, field in [('audit_log', 'action', 'details'),
                                     ('outbox_jobs', "payload->>'action'", 'payload')]:
            self._both_sql(f"ALTER TABLE {table} ADD CONSTRAINT reject_fixture_read "
                           f"CHECK ({action} IS DISTINCT FROM 'secret.read' OR "
                           f"{field}->>'secret_id' IS DISTINCT FROM '{ident}') NOT VALID;")
            try:
                self._batch(['DB_URL', 'TEST_KEY'], denial=INTERNAL)
                self._version(self.first, denial=INTERNAL)
            finally:
                self._both_sql(f'ALTER TABLE {table} DROP CONSTRAINT reject_fixture_read;')
            self._version(self.first, 'original')

    def _queued_batch(self, db, port, headers, change=None, expiring_key=None):
        # Observe the request behind a subject lock, or behind the first
        # row's audit append when checking expiry between batch members.
        f = self.fixture
        marker = 'batch_' + uuid.uuid4().hex
        actor = self.people['alice'][0]
        target = 'audit_chain_head WHERE id=1' if expiring_key else f"users WHERE id='{actor}'"
        payload = batch_body(['DB_HOST', 'DB_URL'] if expiring_key else ['TEST_KEY', 'DB_HOST'])

        def observe(waiting, expired=None):
            clock = ''
            if expired is not None:
                clock = (f"AND EXISTS (SELECT 1 FROM api_keys WHERE id='{expiring_key}' "
                         f"AND (clock_timestamp() >= expires_at) = {expired})")
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                result = f._sql(f"""\\connect {db}
                    SELECT EXISTS (
                        SELECT 1 FROM pg_stat_activity a WHERE a.application_name='{marker}'
                        AND a.state='idle in transaction' AND
                        EXISTS (SELECT 1 FROM pg_stat_activity b WHERE a.pid=ANY(pg_blocking_pids(b.pid)))
                            = {waiting}
                        {clock}
                    );
                """)
                if result.stdout.strip() == 't':
                    return
                time.sleep(0.05 if expired else 0.01)
            raise AssertionError('failed to observe the requested batch wait state')

        args = [f._pg('psql'), '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', str(f.root),
                '-p', str(f.pg_port), '-U', 'fixture_admin', '-d', db]
        with ThreadPoolExecutor(max_workers=1) as clients, subprocess.Popen(
            args, cwd=f.root, env=f.env, stdin=subprocess.PIPE, text=True,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        ) as locker:
            try:
                locker.stdin.write(f"BEGIN; SET LOCAL application_name='{marker}'; "
                                   "SET LOCAL idle_in_transaction_session_timeout='6s'; "
                                   f"SELECT id FROM {target} FOR UPDATE;\n")
                locker.stdin.flush()
                observe(False)
                if expiring_key:
                    f._sql(f"\\connect {db}\nUPDATE api_keys SET expires_at=clock_timestamp() "
                           f"+ interval '1 second' WHERE id='{expiring_key}';")
                pending = clients.submit(post_batch, port, self.batch_path, headers, payload)
                if expiring_key:
                    observe(True, expired=False)
                    observe(True, expired=True)
                else:
                    observe(True)
                    locker.stdin.write(change + '; ')
                locker.stdin.write('COMMIT;\n')
            finally:
                locker.stdin.close()
                locker.wait(timeout=5)
            assert locker.returncode == 0, 'batch authority transaction failed'
            return pending.result(timeout=8)

    def _wait_pair(self, operation, headers, change=None, denial=None, labels=(), missing=(), expiring_key=None):
        before = self._same_state()
        results = []
        for db, port in zip(DATABASES, (self.go_port, self.fixture.port)):
            if operation == VERSION:
                result = self._queued_read(db, port, self.first, headers, self.people['alice'][0], change)
            else:
                result = self._queued_batch(db, port, headers, change, expiring_key)
            results.append(result)
        self._check(operation, before, results, labels, missing, denial)
        logger.info(f'{operation} reached the expected lock wait on both copies.')

    @keyword
    def revocation_while_queued_removes_authority_on_both_routes(self):
        for index, operation in enumerate((BATCH, VERSION)):
            token = self.waiting[index]
            change = f"UPDATE session_tokens SET revoked=true WHERE id='{session_id(token)}'"
            self._wait_pair(operation, bearer(token), change, FORBIDDEN)
            key_id, headers = self.queued_keys[index]
            change = f"DELETE FROM api_keys WHERE id='{key_id}'"
            self._wait_pair(operation, headers, change, NOT_FOUND if operation == BATCH else FORBIDDEN)
            if operation == BATCH:
                self._batch(['TEST_KEY'], headers=bearer(token), denial=INVALID)
                self._batch(['TEST_KEY'], headers=headers, denial=INVALID_KEY)
            else:
                self._version(self.first, headers=bearer(token), denial=INVALID)
                self._version(self.first, headers=headers, denial=INVALID_KEY)

    @keyword
    def batch_authority_changes_filter_names_and_limit_audit_effects(self):
        key_id, headers = self.queued_keys[2]
        change = f"UPDATE api_keys SET scopes=ARRAY['read:DB_*'] WHERE id='{key_id}'"
        self._wait_pair(BATCH, headers, change, labels=('host',), missing=('TEST_KEY',))
        expiring, restricted = self.expiring_key
        self._wait_pair(BATCH, restricted, labels=('host',), missing=('DB_URL',), expiring_key=expiring)
        self._batch(['DB_HOST'], headers=restricted, denial=EXPIRED_KEY)

    @keyword
    def queued_batch_uses_the_current_key_names(self):
        key_id, headers = self.changed_scope
        self._batch(['TEST_KEY', 'DB_HOST'], labels=('host',), missing=('TEST_KEY',), headers=headers)
        change = f"UPDATE api_keys SET scopes=ARRAY['read:TEST_KEY'] WHERE id='{key_id}'"
        self._wait_pair(BATCH, headers, change, labels=('current',), missing=('DB_HOST',))
        self._batch(['TEST_KEY', 'DB_HOST'], labels=('current',), missing=('DB_HOST',), headers=headers)

    @keyword
    def historical_access_is_narrow_and_missing_grants_fail_closed(self):
        f = self.fixture
        before = self._same_state()
        result = f._sql("""
            SELECT has_function_privilege('parity_reader',
                       'keepsave_secret.read_revision(uuid,uuid,bigint)','EXECUTE'),
                   has_function_privilege('parity_vault',
                       'keepsave_secret.read_revision(uuid,uuid,bigint)','EXECUTE'),
                   has_column_privilege('parity_vault','vault_revisions','encrypted_value','SELECT'),
                   has_column_privilege('parity_vault','vault_keys','encrypted_key','SELECT');
        """)
        assert result.stdout.strip() == 'f|t|f|f', 'historical authority exceeds restricted helper'
        # Verify the projection itself, independently of middleware. Return
        # counts only, keeping both encryption layers inside PostgreSQL.
        project = self.project_ids['personal']
        current = self.rows['current']['id']
        for ident, revision, expected in [(current, 1, '1'), (current, 3, '1'), (current, 4, '0'),
                                          (self.rows['removed']['id'], 1, '0'),
                                          (self.rows['team']['id'], 1, '0')]:
            check = f._sql(f"SELECT count(*) FROM keepsave_secret.read_revision("
                           f"'{project}','{ident}',{revision});", role='parity_vault')
            assert check.stdout.strip() == expected, 'revision helper returned an unexpected row'
        for method, path in [('POST', self.first + '/restore'), ('DELETE', self.item), ('PUT', self.item),
                             ('POST', self.personal + '/secrets'), ('POST', self.first)]:
            self._assert_disabled(method, path)
        for change, restore in [
            (f'REVOKE {GRANT} FROM parity_vault;', f'GRANT {GRANT} TO parity_vault;'),
            (f'GRANT {GRANT} TO parity_reader;', f'REVOKE {GRANT} FROM parity_reader;'),
        ]:
            f._sql(change)
            try:
                f._json('/healthz', 200)
                status, _ = f._json('/readyz', 503)
                assert status == {'status': 'unavailable', 'database': 'connected', 'secret_reads': 'unavailable'}
                self._refuse_startup(PRIVILEGE_ERROR)
            finally:
                f._sql(restore)
            f._json('/readyz', 200)
        self._effects(before, (), 'alice')
        self._version(self.first, 'original')

    @keyword
    def neither_read_serves_values_during_database_loss(self):
        before = self._same_state()
        f = self.fixture
        unavailable = error(503, 'service temporarily unavailable', 'SERVICE_UNAVAILABLE')
        f._stop(f.database, signal.SIGINT)
        try:
            for operation in (BATCH, VERSION):
                for headers, denial in [(self.owner, unavailable), (self.all_alpha, INVALID_KEY)]:
                    status = denial['error']['code']
                    for name, port in [('Go', self.go_port), ('Rust', f.port)]:
                        result = (read(port, self.first, headers) if operation == VERSION else
                                  post_batch(port, self.batch_path, headers, batch_body(['TEST_KEY'])))
                        assert result[:2] == (status, denial), f'{name} {operation} wrong outage response'
                    logger.info(f'{operation}: Go {status}, Rust {status}, JSON matched, database unavailable')
        finally:
            f._start_database()
        f._json('/readyz', 200)
        self._effects(before, (), 'alice')
        self._batch(['TEST_KEY'], ('current',))
        self._version(self.first, 'original')
