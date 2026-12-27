"""Compare secret mutations on Go-seeded clones and on a shared private vault.

All values and credentials stay inside this fixture. Robot receives operation
names, status codes and assertion summaries, never requests, rows or responses.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
import hashlib
import hmac
import http.client
import json
import os
import secrets
import signal
import subprocess
import threading
import time
import uuid

from robot.api import logger
from robot.api.deco import keyword, library

from AuthParity import INVALID, PROJECTS, SESSIONS, bearer, session_id
from MetadataParity import FORBIDDEN, HIDDEN_SECRET, MISSING_AUTH, MISSING_PROJECT, NOT_FOUND, error
from SecretReadParity import DATABASES, FIELDS, INTERNAL, INVALID_KEY, LEGACY_DENIAL, SecretReadParity, read

BAD_INPUT = error(400, 'request was invalid', 'INVALID_INPUT')
CONFLICT = error(409, 'conflict with current state', 'CONFLICT')
WRONG_PROJECT = error(403, 'api key not scoped to this project')
AGENT_DENIED = error(403, 'agent token not permitted for this operation')
AUTHORITY_ERROR = 'secret write privileges are invalid'
STORE = 'keepsave_mutate.store_value(uuid,uuid,uuid,text,bigint,uuid,uuid,bytea,bytea,uuid,uuid)'

# One statement gives a consistent view of the commit. No raw wrapping,
# signing or session keys are included. Only fixture ciphertext is checked.
STATE = """
SELECT jsonb_build_object(
    'head', (SELECT jsonb_build_array(revision,entry_hash) FROM audit_chain_head WHERE id=1),
    'audit', (SELECT jsonb_object_agg(id,jsonb_build_array(
        user_id,project_id,action,environment,details,ip_address,prev_hash,entry_hash)) FROM audit_log),
    'jobs', (SELECT jsonb_object_agg(id,jsonb_build_array(
        kind,payload,effect,max_attempts,status,attempt,fence)) FROM outbox_jobs),
    'active', (SELECT jsonb_object_agg(project_id,current_key_id) FROM vault_projects),
    'environments', (SELECT jsonb_object_agg(id,jsonb_build_array(project_id,name)) FROM environments),
    'keys', (SELECT jsonb_object_agg(id,jsonb_build_array(
        project_id,sha256(encrypted_key),sha256(nonce))) FROM vault_keys),
    'live', (SELECT jsonb_object_agg(id,jsonb_build_array(
        project_id,environment_id,key,created_at,updated_at,
        encode(encrypted_value,'hex'),encode(value_nonce,'hex'))) FROM secrets),
    'entries', (SELECT jsonb_object_agg(secret_id,jsonb_build_array(
        project_id,environment_id,secret_key,revision,key_id,deleted)) FROM vault_entries),
    'history', (SELECT jsonb_object_agg(secret_id::text||'/'||revision,jsonb_build_array(
        project_id,key_id,operation,actor_id,created_at,
        encode(encrypted_value,'hex'),encode(nonce,'hex'))) FROM vault_revisions)
);
"""


@dataclass(frozen=True, repr=False)
class Target:
    project: str
    env: str
    name: str
    ids: tuple = ()

    def path(self, index=0):
        base = PROJECTS + '/' + self.project + '/secrets'
        return base + '/' + self.ids[index] if self.ids else base


def send(port, method, path, headers, payload):
    data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=8)) as conn:
        conn.request(method, path, body=data, headers={
            'User-Agent': 'KeepSave-Robot-Parity', 'Content-Type': 'application/json', **headers})
        response = conn.getresponse()
        raw = response.read((64 << 10) + 1)
        assert len(raw) <= 64 << 10, 'unexpected fixture response size'
        assert response.headers.get_content_type() == 'application/json', 'expected JSON'
        return response.status, json.loads(raw), response.getheader('Cache-Control')


def event_hash(key, previous, actor, project, action, environment, details):
    # Go canonicalizes the JSON map and HTML-escapes names, then frames
    # the seven byte strings with unsigned big-endian byte lengths.
    encoded = json.dumps(details, sort_keys=True, ensure_ascii=False, separators=(',', ':'))
    for source, escaped in [('<', r'\u003c'), ('>', r'\u003e'), ('&', r'\u0026')]:
        encoded = encoded.replace(source, escaped)
    mac = hmac.new(key, digestmod=hashlib.sha256)
    for field in (previous, actor, project, action, environment, encoded, ''):
        data = field.encode()
        mac.update(len(data).to_bytes(8, 'big'))
        mac.update(data)
    return mac.hexdigest()


def added(before, after, field):
    old, new = before[field], after[field]
    assert len(new) == len(old) + 1, 'wrong change count in ' + field
    assert all(new.get(k) == v for k, v in old.items()), 'an earlier row changed in ' + field
    return next(v for k, v in new.items() if k not in old)


@library(scope='SUITE')
class SecretWriteParity(SecretReadParity):
    def _seed_values(self):
        # Keep the parent stack lifecycle and supply small independent targets
        # for concurrency, rollback and rotation tests.
        self.owner = bearer(self.people['alice'][1])
        self.member = bearer(self.people['bob'][1])
        self.personal = PROJECTS + '/' + self.project_ids['personal']
        self.team = PROJECTS + '/' + self.project_ids['assigned']
        self.collection = self.personal + '/secrets?environment=alpha'
        self.rows, self.env_names = {}, {}
        shared = self._go('POST', PROJECTS, 201, self.owner, {'name': 'shared-write-fixture'})
        self.project_ids['shared'] = str(uuid.UUID(shared['project']['id']))
        self.rotated = self._existing('ROTATED')
        self.item = self.rotated.path()
        self._go('POST', self.personal + '/rotate-keys', 200, self.owner)
        self.plain = self._existing('DIRECT')
        self.legacy = self._enrolled_legacy()
        self.sensitive = self._existing('WRITE_SCOPED')
        self.uat = self._existing('WRITE_OTHER', 'uat')
        self.team_item = self._existing('TEAM', project='assigned')
        self.retry = self._existing('RETRY')
        self.racing = self._existing('CAS')
        self.deleted = self._existing('REMOVED')
        self._go('DELETE', self.deleted.path() + '?expected_revision=1', 204, self.owner)
        self.read_only = {'X-API-Key': self.key}
        self.write_only = self._key('write')[1]
        self.scoped = self._key('write:WRITE_*')[1]
        self.any_env = self._key('write:WRITE_*', None)[1]
        expired_id, self.expired_key = self._key('write')
        self.fixture._sql(f"UPDATE api_keys SET expires_at=now()-interval '2 seconds' WHERE id='{expired_id}';")
        self.waiting_key = self._key('write')
        self.waiting_session = self._login('alice')
        self.revoked = bearer(self._login('alice'))
        self._go('POST', '/api/v1/auth/logout', 204, self.revoked)
        self.agent = bearer(self._issue_agent()[3]['token'])

    def _new(self, name, env='alpha', project='personal'):
        return Target(self.project_ids[project], env, name)

    def _existing(self, name, env='alpha', project='personal'):
        target = self._new(name, env, project)
        self._create(name, name, secrets.token_hex(24), env, PROJECTS + '/' + target.project)
        return replace(target, ids=(self.rows[name]['id'],) * 2)

    def _enrolled_legacy(self):
        # Enrollment preserves older VARCHAR(255) names measured in characters.
        # Rewrap a synthetic value under a fresh retained key through the actual
        # Go crypto peer. The pair is passed over pipes, never in Robot data.
        target = self._new('ก' * 86)
        project, source = target.project, self.plain.ids[0]
        frame = self.fixture._sql(f"""
            SELECT encode(k.nonce || k.encrypted_key || r.nonce || r.encrypted_value,'hex')
            FROM vault_revisions r JOIN vault_keys k ON k.id=r.key_id AND k.project_id=r.project_id
            WHERE r.secret_id='{source}' AND r.revision=1;
        """).stdout.strip()
        audit = hmac.digest(self.master, b'keepsave/audit-chain/v1', hashlib.sha256)
        response = subprocess.run([os.environ['KEEPSAVE_GO_CRYPTO_REFERENCE']],
                                  input=self.master + audit + bytes.fromhex(frame), env={},
                                  capture_output=True, timeout=10, check=True).stdout
        assert len(response) == len(bytes.fromhex(frame)), 'unexpected Go envelope length'
        nonce, wrapped = response[:12].hex(), response[12:60].hex()
        value_nonce, cipher = response[60:72].hex(), response[72:].hex()
        ident, key = str(uuid.uuid4()), str(uuid.uuid4())
        env = self.rows['DIRECT']['environment_id']
        self.fixture._sql(f"""
            BEGIN;
            INSERT INTO vault_keys(id,project_id,encrypted_key,nonce)
                VALUES ('{key}','{project}',decode('{wrapped}','hex'),decode('{nonce}','hex'));
            INSERT INTO vault_entries(secret_id,project_id,environment_id,secret_key,revision,key_id)
                VALUES ('{ident}','{project}','{env}','{target.name}',1,'{key}');
            INSERT INTO secrets(id,project_id,environment_id,key,encrypted_value,value_nonce)
                VALUES ('{ident}','{project}','{env}','{target.name}',
                        decode('{cipher}','hex'),decode('{value_nonce}','hex'));
            INSERT INTO vault_revisions(secret_id,project_id,revision,key_id,encrypted_value,nonce,operation)
                VALUES ('{ident}','{project}',1,'{key}',decode('{cipher}','hex'),
                        decode('{value_nonce}','hex'),'baseline');
            COMMIT;
        """)
        return replace(target, ids=(ident, ident))

    @keyword
    def start_secret_write_stack(self):
        # Reader, value and mutation pools, Go and a separate privilege
        # probe must fit alongside PostgreSQL's reserved admin slots.
        self.fixture.max_connections = 18
        self.start_secret_read_stack()
        f = self.fixture
        for method, path in [('POST', self.personal + '/secrets'), ('PUT', self.item)]:
            assert f._request(path, method, self.owner)[0] == 404, 'write exposed without opt-in'
        f.stop_public_api()
        self.audit_key = hmac.digest(self.master, b'keepsave/audit-chain/v1', 'sha256')
        grants = Path(__file__).resolve().parents[1] / 'sql/secret-write-grants.sql'
        f._sql('CREATE ROLE parity_mutator LOGIN; GRANT CONNECT ON DATABASE postgres TO parity_mutator;')
        f._sql("\\set writer parity_mutator\n" + grants.read_text())
        self.env.update(KEEPSAVE_RUST_SECRET_WRITES='1',
                        KEEPSAVE_RUST_SECRET_WRITER_DATABASE_URL=f._database_url('parity_mutator'))
        f._start_rust_api('parity_reader', self.env)
        f._json('/readyz', 200)
        assert self._snapshot(DATABASES[0]) == self._snapshot(DATABASES[1]), 'Go vault clone differs'

    @keyword
    def stop_secret_write_stack(self):
        try:
            if self.cloned:
                # Generated secret IDs and chained hashes now legitimately differ.
                # Ask Go to verify every committed Rust link against the stored tip.
                self._stop_go()
                self._start_go('postgres')
                self._go('GET', SESSIONS, 200, self.owner)
                logger.info('Go accepted the complete Rust-written chain on restart.')
        finally:
            self.stop_parity_stack()

    def _snapshot(self, database):
        return json.loads(self.fixture._sql(f'\\connect {database}\n' + STATE).stdout)

    def _check_event(self, before, after, target, ident, revision, actor, action):
        user = self.people[actor][0]
        seq, previous = before['head']
        details = {'secret_id': ident, 'key': target.name, 'revision': revision}
        link = event_hash(self.audit_key, previous, user, target.project, action, target.env, details)
        assert after['head'] == [seq + 1, link], 'chain tip or revision differs from the expected event'
        event = [user, target.project, action, target.env, details, '', previous, link]
        assert added(before, after, 'audit') == event, 'unexpected audit record'
        payload = {'project_id': target.project, 'secret_id': ident, 'revision': revision, 'action': action}
        assert added(before, after, 'jobs') == ['vault.event', payload, 'local', 5, 'pending', 0, 0], \
            'wrong local job payload or delivery settings'

    def _stored(self, before, after, result, target, index, revision, value, actor='alice'):
        creating = not target.ids
        expected_status = 201 if creating else 200
        assert result[0] == expected_status, f'expected HTTP {expected_status}, got {result[0]}'
        body = result[1]
        assert set(body) == {'secret'} and set(body['secret']) == FIELDS, 'wrong write projection'
        row = body['secret']
        ident = row['id']
        assert uuid.UUID(ident).version == 4, 'expected a generated UUID'
        if creating:
            assert ident not in before['entries'] and revision == 1, 'creation reused an existing ID'
        else:
            assert ident == target.ids[index], 'the requested secret identity changed'
            assert before['entries'][ident][3] == revision - 1, 'write skipped a revision'
        assert row['project_id'] == target.project and row['key'] == target.name
        assert row['value'] == value and row['revision'] == revision, 'wrong write result'
        assert before['active'] == after['active'] and before['keys'] == after['keys']
        assert before['environments'] == after['environments']
        assert before['environments'][row['environment_id']] == [target.project, target.env]
        key_id = before['active'][target.project]
        binding = [target.project, row['environment_id'], target.name, revision, key_id, False]
        assert after['entries'] == {**before['entries'], ident: binding}, 'wrong journal pointer'

        live = after['live'][ident]
        assert after['live'] == {**before['live'], ident: live}, 'unrelated live value changed'
        assert live[:3] == binding[:3], 'live row has a different identity'
        if not creating:
            assert before['live'][ident][3] == live[3], 'creation time changed during update'
        for field, stamp in [('created_at', live[3]), ('updated_at', live[4])]:
            assert datetime.fromisoformat(row[field]) == datetime.fromisoformat(stamp), 'wrong response time'
        history = added(before, after, 'history')
        assert after['history'][f'{ident}/{revision}'] == history, 'wrong journal entry'
        operation = 'create' if creating else 'update'
        assert history[:4] == [target.project, key_id, operation, self.people[actor][0]], 'wrong actor or key'
        assert live[-2:] == history[-2:], 'live ciphertext or nonce differs from journal'
        ciphertext, nonce = (bytes.fromhex(x) for x in live[-2:])
        assert len(nonce) == 12 and len(ciphertext) == len(value.encode()) + 16, 'wrong envelope sizes'
        assert value.encode() not in ciphertext, 'plaintext persisted in the encrypted field'
        assert not any(r[1] == key_id and r[-1] == history[-1] for r in before['history'].values()), \
            'a nonce was reused under the same key'
        action = 'secret.created' if creating else 'secret.updated'
        self._check_event(before, after, target, ident, revision, actor, action)
        return row

    def _payload(self, target, value, expected=None):
        if target.ids:
            return {'value': value} if expected is None else {'value': value, 'expected_revision': expected}
        return {'environment': target.env, 'key': target.name, 'value': value}

    def _write(self, target, revision, value=None, *, expected=None, actor='alice', headers=None, payload=None):
        value = value if value is not None else secrets.token_hex(24)
        method = 'PUT' if target.ids else 'POST'
        headers = self.owner if headers is None else headers
        payload = self._payload(target, value, expected) if payload is None else payload
        rows, nonces = [], []
        for index, (db, port) in enumerate(zip(DATABASES, (self.go_port, self.fixture.port))):
            before = self._snapshot(db)
            result = send(port, method, target.path(index), headers, payload)
            after = self._snapshot(db)
            if index:
                assert result[2] == 'no-store', 'Rust write response must be private'
            row = self._stored(before, after, result, target, index, revision, value, actor)
            rows.append(row)
            nonces.append(after['live'][row['id']][-1])
        assert nonces[0] != nonces[1], 'independent writers reused a nonce under the cloned project key'
        # UUIDs are generated separately on creation. Check every timestamp
        # against the actual committed row before comparing portable fields.
        ignored = {'created_at', 'updated_at'}
        if not target.ids or target.ids[0] != target.ids[1]:
            ignored.add('id')
        for field in FIELDS - ignored:
            assert rows[0][field] == rows[1][field], 'Go/Rust write differs in ' + field
        for field in ('created_at', 'updated_at'):
            offsets = [datetime.fromisoformat(row[field]).utcoffset() for row in rows]
            assert offsets[0] == offsets[1], 'response timezones differ'
        logger.info(f'{method} secret: Go {result[0]}, Rust {result[0]}, projections and committed effects matched')
        return replace(target, ids=tuple(r['id'] for r in rows))

    def _deny(self, method, target, payload, denial, headers=None):
        headers = self.owner if headers is None else headers
        status = denial['error']['code']
        for index, (db, port) in enumerate(zip(DATABASES, (self.go_port, self.fixture.port))):
            path = target.path(index) if isinstance(target, Target) else target
            before = self._snapshot(db)
            code, body, cache = send(port, method, path, headers, payload)
            if code != status or body != denial:
                name = 'Rust' if index else 'Go'
                raise AssertionError(f'{name} {method} expected HTTP {status}, got {code}, '
                                     f'error envelope matched: {body == denial}')
            if index:
                assert cache == 'no-store', 'cacheable Rust write error'
            assert self._snapshot(db) == before, 'failed write changed the vault, chain or outbox'
        logger.info(f'{method} secret: Go {status}, Rust {status}, exact error JSON and unchanged state')

    @keyword
    def synthetic_credentials_require_current_write_authority(self):
        target = self._new('TOKEN_CHECK')
        payload = self._payload(target, secrets.token_hex(24))
        for headers, denial in [
            ({}, MISSING_AUTH), (self.revoked, INVALID), (bearer('invalid-fixture-token'), INVALID),
            ({'Authorization': 'Basic invalid'}, error(401, 'invalid authorization format')),
            (self.member, LEGACY_DENIAL), (self.agent, AGENT_DENIED), (self.read_only, FORBIDDEN),
            (self.expired_key, error(401, 'api key expired')),
            ({**self.owner, 'X-API-Key': 'invalid-fixture-key'}, INVALID_KEY),
        ]:
            self._deny('POST', target, payload, denial, headers)
            self._deny('PUT', self.plain, {'value': secrets.token_hex(24)}, denial, headers)
        self._deny('POST', target, b'{', MISSING_AUTH, {})
        self._deny('PUT', self.plain, b'{', FORBIDDEN, self.read_only)
        self._write(target, 1, headers={**self.owner, 'X-API-Key': ''})

    @keyword
    def create_and_update_preserve_bytes_and_revision_rules(self):
        target = self._new('WRITE_ไทย<&>')
        value = secrets.token_hex(24) + '-ไทย-☀\x00\n"\\&<>'
        created = self._write(target, 1, value)
        self._deny('POST', target, self._payload(target, secrets.token_hex(24)), INTERNAL)
        self._write(created, 2, value, expected=1)
        self._deny('PUT', created, self._payload(created, secrets.token_hex(24), 1), CONFLICT)
        self._deny('PUT', created, self._payload(created, secrets.token_hex(24), 99), CONFLICT)
        self._write(created, 3)
        next_value = secrets.token_hex(24)
        self._write(created, 4, next_value, payload={'value': next_value, 'expected_revision': None})
        self._write(self.rotated, 3, expected=2)

    @keyword
    def write_only_key_and_name_environment_scopes_are_enforced(self):
        new = self._new('WRITE_NEW')
        created = self._write(new, 1, headers={**self.member, **self.scoped})
        self._write(created, 2, headers=self.scoped, expected=1)
        self._write(self.sensitive, 2, headers=self.write_only, expected=1)
        self._write(self.uat, 2, headers=self.any_env, expected=1)
        for index, (db, port) in enumerate(zip(DATABASES, (self.go_port, self.fixture.port))):
            before = self._snapshot(db)
            assert read(port, created.path(index), self.scoped)[:2] == (403, FORBIDDEN)
            assert self._snapshot(db) == before, 'write-only credential obtained read authority'
        for target, denial in [(self._new('OTHER'), FORBIDDEN), (self._new('WRITE_UAT', 'uat'), FORBIDDEN),
                               (self._new('WRITE_TEAM', project='assigned'), WRONG_PROJECT)]:
            self._deny('POST', target, self._payload(target, secrets.token_hex(24)), denial, self.scoped)
        for target, denial in [(self.plain, HIDDEN_SECRET), (self.uat, HIDDEN_SECRET),
                               (self.team_item, WRONG_PROJECT)]:
            self._deny('PUT', target, {'value': secrets.token_hex(24)}, denial, self.scoped)
        self._deny('PUT', self.sensitive.path() + '?environment=uat',
                   {'value': secrets.token_hex(24)}, FORBIDDEN, self.scoped)
        self._deny('PUT', self.sensitive, {'environment': 'uat', 'value': secrets.token_hex(24)},
                   FORBIDDEN, self.scoped)

    @keyword
    def legacy_names_remain_updatable_without_relaxing_creation(self):
        target = self._new('ก' * 86)
        self._deny('POST', target, self._payload(target, secrets.token_hex(24)), BAD_INPUT)
        self._write(self.legacy, 2, expected=1)

    @keyword
    def organization_role_changes_bind_the_actual_actor(self):
        target = self._new('EDITOR_CREATES', project='assigned')
        member = f"organization_id='{self.org}' AND user_id='{self.people['bob'][0]}'"
        self._deny('POST', target, self._payload(target, secrets.token_hex(24)), LEGACY_DENIAL, self.member)
        self._deny('PUT', self.team_item, {'value': secrets.token_hex(24)}, LEGACY_DENIAL, self.member)
        self._both_sql(f"UPDATE organization_members SET role='editor' WHERE {member};")
        try:
            self._write(target, 1, actor='bob', headers=self.member)
            self._write(self.team_item, 2, actor='bob', headers=self.member, expected=1)
        finally:
            self._both_sql(f"UPDATE organization_members SET role='viewer' WHERE {member};")
        self._deny('PUT', self.team_item, {'value': secrets.token_hex(24)}, LEGACY_DENIAL, self.member)

    @keyword
    def invalid_inputs_and_missing_secrets_have_no_durable_effect(self):
        target = self._new('BAD_INPUT')
        value = secrets.token_hex(24)
        good = self._payload(target, value)
        for body in (b'', b'{', b'[]', b'null', {}, {'value': value}, {**good, 'environment': 'ALPHA'},
                     {**good, 'environment': 'test'}, {**good, 'value': False}, {**good, 'value': ''},
                     b'{"value":"' + b'x' * (1 << 20) + b'"}'):
            self._deny('POST', target, body, BAD_INPUT)
        for bad_key in ('', 'a b', 'a=b', 'line\nbreak', 'x' * 256, 'ก' * 86):
            self._deny('POST', target, {**good, 'key': bad_key}, BAD_INPUT)
        for body in (b'{', {}, {'value': ''}, {'value': 7}, {'value': None}):
            self._deny('PUT', self.plain, body, BAD_INPUT)
        for invalid in (False, 0, -1, 1.5, '1', 1 << 63):
            self._deny('PUT', self.plain, {'value': value, 'expected_revision': invalid}, BAD_INPUT)
        self._deny('POST', PROJECTS + '/bad/secrets', good, error(400, 'invalid project id'))
        self._deny('POST', PROJECTS + '/' + self.project_ids['deleted'] + '/secrets', good, MISSING_PROJECT)
        self._deny('PUT', self.personal + '/secrets/bad', {'value': value}, error(400, 'invalid secret id'))
        self._deny('PUT', self.personal + '/secrets/bad', {'value': value},
                   error(400, 'invalid resource id'), self.write_only)
        for path in (self.deleted.path(), self.personal + '/secrets/' + str(uuid.uuid4()),
                     self.team_item.path().replace(self.team, self.personal)):
            self._deny('PUT', path, {'value': value}, NOT_FOUND)
            self._deny('PUT', path, {'value': value}, HIDDEN_SECRET, self.write_only)
        # A tombstone does not prohibit a new secret with the same name.
        self._write(self._new('REMOVED'), 1)

    @keyword
    def audit_outbox_and_journal_failures_roll_back_both_mutations_and_recover(self):
        for index, (table, expression) in enumerate([
            ('audit_log', "action NOT IN ('secret.created','secret.updated')"),
            ('outbox_jobs', "payload->>'action' NOT IN ('secret.created','secret.updated')"),
            ('vault_revisions', "operation NOT IN ('create','update')"),
        ]):
            self._both_sql(f'ALTER TABLE {table} ADD CONSTRAINT reject_fixture_write '
                           f'CHECK ({expression}) NOT VALID;')
            target = self._new('ROLLBACK_' + str(index))
            try:
                self._deny('POST', target, self._payload(target, secrets.token_hex(24)), INTERNAL)
                self._deny('PUT', self.retry, self._payload(self.retry, secrets.token_hex(24), index + 1), INTERNAL)
            finally:
                self._both_sql(f'ALTER TABLE {table} DROP CONSTRAINT reject_fixture_write;')
            self._write(target, 1)
            self._write(self.retry, index + 2, expected=index + 1)

    def _race(self, database, ports, target, index, revision):
        before = self._snapshot(database)
        values = [secrets.token_hex(24), secrets.token_hex(24)]
        barrier = threading.Barrier(2, timeout=5)

        def contender(which):
            barrier.wait()
            return send(ports[which], 'PUT', target.path(index), self.owner,
                        self._payload(target, values[which], revision))

        with ThreadPoolExecutor(max_workers=2) as clients:
            results = list(clients.map(contender, (0, 1)))
        codes = [item[0] for item in results]
        assert sorted(codes) == [200, 409], 'expected one committed change and one conflict'
        assert results[codes.index(409)][1] == CONFLICT, 'unexpected racing conflict envelope'
        winner = codes.index(200)
        after = self._snapshot(database)
        self._stored(before, after, results[winner], target, index, revision + 1, values[winner])
        return winner, values[winner]

    @keyword
    def simultaneous_updates_have_one_commit_and_one_conflict(self):
        for index, (db, port) in enumerate(zip(DATABASES, (self.go_port, self.fixture.port))):
            self._race(db, [port, port], self.racing, index, 1)
        logger.info('Go and Rust each committed exactly one update with one receipt and rejected the stale writer.')

    def _blocked_write(self, db, port, method, target, actor, headers, change):
        # Wait for admission to finish on each clone. Release the subject
        # row only after the credential has been revoked in the same commit.
        f = self.fixture
        marker = 'mutator_' + uuid.uuid4().hex
        payload = self._payload(target, secrets.token_hex(24))

        def observe(blocked):
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                result = f._sql(f"""
                    SELECT EXISTS (
                        SELECT 1 FROM pg_stat_activity a WHERE a.application_name='{marker}'
                        AND a.state='idle in transaction' AND
                        EXISTS (SELECT 1 FROM pg_stat_activity b WHERE a.pid=ANY(pg_blocking_pids(b.pid)))
                            = {blocked}
                    );
                """)
                if result.stdout.strip() == 't':
                    return
                time.sleep(0.01)
            raise AssertionError('expected a blocked secret write')

        args = [f._pg('psql'), '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', str(f.root),
                '-p', str(f.pg_port), '-U', 'fixture_admin', '-d', db]
        with ThreadPoolExecutor(max_workers=1) as clients, subprocess.Popen(
            args, cwd=f.root, env=f.env, stdin=subprocess.PIPE, text=True,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        ) as locker:
            try:
                locker.stdin.write(f"BEGIN; SET LOCAL application_name='{marker}'; "
                                   "SET LOCAL idle_in_transaction_session_timeout='6s'; "
                                   f"SELECT id FROM users WHERE id='{actor}' FOR UPDATE;\n")
                locker.stdin.flush()
                observe(False)
                pending = clients.submit(send, port, method, target.path(), headers, payload)
                observe(True)
                locker.stdin.write(change + '; COMMIT;\n')
            finally:
                locker.stdin.close()
                locker.wait(timeout=5)
            assert locker.returncode == 0, 'fixture authority transaction failed'
            return pending.result(timeout=8)

    @keyword
    def revocation_during_a_wait_blocks_both_mutations(self):
        key_id, key = self.waiting_key
        revoke = f"UPDATE session_tokens SET revoked=true WHERE id='{session_id(self.waiting_session)}'"
        remove = f"DELETE FROM api_keys WHERE id='{key_id}'"
        for method, target, headers, change, later in [
            ('POST', self._new('QUEUED'), bearer(self.waiting_session), revoke, INVALID),
            ('PUT', self.plain, key, remove, INVALID_KEY),
        ]:
            for db, port in zip(DATABASES, (self.go_port, self.fixture.port)):
                before = self._snapshot(db)
                status, body, _ = self._blocked_write(db, port, method, target, self.people['alice'][0], headers, change)
                assert status == 403 and body == FORBIDDEN, f'queued {method} returned HTTP {status}'
                assert self._snapshot(db) == before, 'queued operation changed durable vault state'
            logger.info(f'Queued {method}: Go 403, Rust 403, writes rejected after authority changed.')
            self._deny(method, target, self._payload(target, secrets.token_hex(24)), later, headers)

    def _shared_write(self, port, target, revision, value):
        # Go and Rust are both pointing at the Rust database for this test.
        method = 'PUT' if target.ids else 'POST'
        payload = self._payload(target, value, revision - 1)
        before = self._snapshot('postgres')
        result = send(port, method, target.path(), self.owner, payload)
        after = self._snapshot('postgres')
        row = self._stored(before, after, result, target, 0, revision, value)
        return replace(target, ids=(row['id'],) * 2)

    def _shared_read(self, port, target, revision, value):
        before = self._snapshot('postgres')
        code, body, _ = read(port, target.path(), self.owner)
        assert code == 200 and set(body) == {'secret'}, 'other server could not read the stored secret'
        row = body['secret']
        assert row['id'] == target.ids[0] and row['revision'] == revision
        assert row['value'] == value, 'the other implementation decrypted a different value'
        after = self._snapshot('postgres')
        for field in ('active', 'keys', 'live', 'history', 'entries'):
            assert before[field] == after[field], 'reading changed ' + field
        self._check_event(before, after, target, target.ids[0], revision, 'alice', 'secret.read')

    @keyword
    def each_server_decrypts_the_others_writes_across_rotation(self):
        self._stop_go()
        try:
            self._start_go('postgres')
            go, rust = self.go_port, self.fixture.port
            values = [secrets.token_hex(24) + '-ไทย-☀' for _ in range(4)]
            first = self._shared_write(go, self._new('FROM_GO', project='shared'), 1, values[0])
            self._shared_read(rust, first, 1, values[0])
            second = self._shared_write(rust, self._new('FROM_RUST', project='shared'), 1, values[1])
            self._shared_read(go, second, 1, values[1])

            # Go rotates both values. Assert that the original revisions still
            # reference the retained key while both readers consume the fresh one.
            before = self._snapshot('postgres')
            self._go('POST', PROJECTS + '/' + first.project + '/rotate-keys', 200, self.owner)
            after = self._snapshot('postgres')
            old, new = before['active'][first.project], after['active'][first.project]
            assert old != new and before['keys'][old] == after['keys'][old], 'missing retained wrapping'
            assert all(after['history'].get(k) == v for k, v in before['history'].items()), 'history rewritten'
            for item in (first, second):
                assert after['history'][item.ids[0] + '/1'][1] == old
                assert after['history'][item.ids[0] + '/2'][1:3] == [new, 'rotation']
            self._check_event(before, after, Target(first.project, '', ''), str(uuid.UUID(int=0)),
                              0, 'alice', 'key.dek_rotated')
            self._shared_read(rust, first, 2, values[0])
            self._shared_read(rust, second, 2, values[1])
            self._shared_write(rust, first, 3, values[2])
            self._shared_read(go, first, 3, values[2])
            self._shared_write(go, second, 3, values[3])
            self._shared_read(rust, second, 3, values[3])
            logger.info('Go and Rust decrypted one another’s creates and updates across a real Go key rotation.')

            winner, value = self._race('postgres', [go, rust], first, 0, 3)
            self._shared_read([rust, go][winner], first, 4, value)
            logger.info('Concurrent Go/Rust writers committed one revision, one audit event and one job.')
        finally:
            self._stop_go()
            self._start_go('go_reference')

    @keyword
    def the_writer_requires_separate_narrow_privileges(self):
        f = self.fixture
        before = self._snapshot('postgres')
        self._refuse_startup(KEEPSAVE_RUST_SECRET_READS='0')
        self._refuse_startup(KEEPSAVE_RUST_SECRET_WRITES='true')
        for role in ('parity_reader', 'parity_vault', 'fixture_admin'):
            self._refuse_startup(KEEPSAVE_RUST_SECRET_WRITER_DATABASE_URL=f._database_url(role))
        result = f._sql(f"""
            SELECT EXISTS (
                SELECT 1 FROM pg_catalog.pg_class c
                WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p')
                  AND c.relname <> 'audit_chain_head'
                  AND (has_any_column_privilege(current_user,c.oid,'INSERT,UPDATE')
                       OR has_table_privilege(current_user,c.oid,'DELETE,TRUNCATE,TRIGGER'))
            ), EXISTS (
                SELECT 1 FROM (VALUES
                    ('users','password_hash'), ('jwt_keys','private_key_encrypted'),
                    ('session_tokens','token_hash'), ('api_keys','hashed_key'),
                    ('projects','encrypted_dek'), ('secrets','encrypted_value'),
                    ('vault_keys','encrypted_key'), ('vault_revisions','encrypted_value')
                ) AS private(tbl,col) WHERE has_column_privilege(current_user,tbl,col,'SELECT')
            ), has_function_privilege('{STORE}', 'EXECUTE');
        """, role='parity_mutator')
        assert result.stdout.strip() == 'f|f|t', 'unexpected direct writer authority'
        separated = f._sql(f"""
            SELECT bool_or(has_function_privilege(rolname, '{STORE}', 'EXECUTE')
                        OR has_schema_privilege(rolname, 'keepsave_mutate', 'USAGE'))
            FROM pg_catalog.pg_roles WHERE rolname IN ('parity_reader', 'parity_vault');
        """)
        assert separated.stdout.strip() == 'f', 'read profile has write capabilities'
        # Supply valid project, environment and key bindings but no event
        # or job. Even unexpected success is rolled back in this fixture.
        denied = f._sql(f"""
            BEGIN;
            SELECT keepsave_mutate.store_value(
                a.project_id, gen_random_uuid(), e.id, 'NO_RECEIPTS', 0,
                '{self.people['alice'][0]}', a.key_id, gen_random_bytes(17), gen_random_bytes(12),
                gen_random_uuid(), gen_random_uuid())
            FROM keepsave_mutate.active_keys a JOIN public.environments e ON e.project_id=a.project_id
            WHERE a.project_id='{self.project_ids['personal']}' AND e.name='alpha';
            ROLLBACK;
        """, role='parity_mutator', check=False)
        assert denied.returncode and 'vault write binding failed' in denied.stderr, \
            'storage helper did not reject absent audit and outbox receipts'
        for grant in (f'EXECUTE ON FUNCTION {STORE}', 'SELECT ON keepsave_mutate.active_keys',
                      'INSERT ON keepsave_mutate.audit_entries', 'INSERT ON keepsave_mutate.vault_jobs'):
            f._sql(f'REVOKE {grant} FROM parity_mutator;')
            try:
                f._json('/healthz', 200)
                body, _ = f._json('/readyz', 503)
                assert body == {'status': 'unavailable', 'database': 'connected', 'secret_writes': 'unavailable'}
                self._refuse_startup(AUTHORITY_ERROR)
            finally:
                f._sql(f'GRANT {grant} TO parity_mutator;')
            f._json('/readyz', 200)
        for remove, restore in [
            ('ALTER TABLE vault_revisions DISABLE TRIGGER vault_count_sealed_revision',
             'ALTER TABLE vault_revisions ENABLE TRIGGER vault_count_sealed_revision'),
            ('DROP INDEX vault_revision_key_nonce',
             'CREATE UNIQUE INDEX vault_revision_key_nonce ON vault_revisions(key_id,nonce) WHERE octet_length(nonce)=12'),
        ]:
            f._sql(remove)
            try:
                f._json('/readyz', 503)
                self._refuse_startup(AUTHORITY_ERROR)
            finally:
                f._sql(restore)
            f._json('/readyz', 200)
        for method, path in [('DELETE', self.item), ('POST', self.item + '/versions/1/restore')]:
            assert f._request(path, method, self.owner)[0] == 404, 'unexpected vault write route'
        assert self._snapshot('postgres') == before, 'configuration probes changed the vault'

    @keyword
    def database_loss_refuses_changes_until_restored(self):
        before = [self._snapshot(db) for db in DATABASES]
        f = self.fixture
        unavailable = error(503, 'service temporarily unavailable', 'SERVICE_UNAVAILABLE')
        target = self._new('OUTAGE')
        f._stop(f.database, signal.SIGINT)
        try:
            for method, item in [('POST', target), ('PUT', self.plain)]:
                payload = self._payload(item, secrets.token_hex(24))
                for headers, denial in [(self.owner, unavailable), (self.write_only, INVALID_KEY)]:
                    status = denial['error']['code']
                    for name, port in [('Go', self.go_port), ('Rust', f.port)]:
                        result = send(port, method, item.path(), headers, payload)
                        assert result[:2] == (status, denial), f'{name} {method} outage mismatch'
                    logger.info(f'{method} secret: Go {status}, Rust {status}, exact outage JSON matched')
        finally:
            f._start_database()
        f._json('/readyz', 200)
        assert [self._snapshot(db) for db in DATABASES] == before, 'outage request left a change behind'
        created = self._write(target, 1)
        self._write(created, 2, expected=1)
