"""Compare Go and Rust read endpoints using one disposable, Go-migrated database."""

import base64
import hashlib
import http.client
import json
import os
from datetime import datetime
from pathlib import Path
from urllib.parse import urlencode
import secrets
import signal
import socket
import subprocess
import tempfile
import threading
import time
import uuid

from robot.api import logger
from robot.api.deco import keyword, library
from Acceptance import Acceptance

PROJECTS = '/api/v1/projects'
SESSIONS = '/api/v1/account/sessions'
READS = (PROJECTS, SESSIONS)
INVALID = {'error': {'code': 401, 'message': 'invalid or expired token'}}
GRANTS = """
CREATE ROLE parity_reader LOGIN;
REVOKE ALL ON DATABASE postgres FROM PUBLIC;
GRANT CONNECT ON DATABASE postgres TO parity_reader;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
"""


def bearer(token):
    return {'Authorization': 'Bearer ' + token}


def session_id(token):
    # Use the Go-issued sid only for the test's independent expected result.
    payload = token.split('.')[1]
    claims = json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))
    return str(uuid.UUID(claims['sid']))


def request(port, method, path, headers=None, payload=None):
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=8)
    try:
        body = json.dumps(payload) if payload is not None else None
        conn.request(method, path, body=body, headers={
            'User-Agent': 'KeepSave-Robot-Parity', 'Content-Type': 'application/json',
            **(headers or {}),
        })
        response = conn.getresponse()
        raw = response.read((64 << 10) + 1)
        if len(raw) > 64 << 10:
            raise AssertionError(f'{method} {path} exceeded fixture response bound')
        return response.status, json.loads(raw) if raw else None
    finally:
        conn.close()


def mismatch_hint(reference, actual):
    # Restrict reports to known schema fields. Credential material and arbitrary
    # response values must never end up in Robot output.
    for collection in ('projects', 'sessions'):
        if not isinstance(reference, dict) or not isinstance(actual, dict):
            break
        if collection not in reference or collection not in actual:
            continue
        left, right = reference[collection], actual[collection]
        if not isinstance(left, list) or not isinstance(right, list):
            return f'{collection} type'
        if len(left) != len(right):
            return f'{collection} count (Go {len(left)}, Rust {len(right)})'
        for index, (expected, got) in enumerate(zip(left, right)):
            if not isinstance(expected, dict) or not isinstance(got, dict):
                return f'{collection}[{index}] type'
            if expected.keys() != got.keys():
                return f'{collection}[{index}] field set'
            for field in ('id','owner_id','name','description','current','status','created_at',
                          'updated_at','expires_at','user_agent','ip_address','allowed_origins',
                          'embed_policy_enabled'):
                if expected.get(field) == got.get(field):
                    continue
                detail = f'{collection}[{index}].{field}'
                if field in ('created_at', 'updated_at', 'expires_at'):
                    try:
                        a = datetime.fromisoformat(expected[field])
                        b = datetime.fromisoformat(got[field])
                        detail += f' (same instant {a == b}, Go offset {a.utcoffset()}, Rust offset {b.utcoffset()})'
                    except (TypeError, ValueError):
                        pass
                return detail
    return 'response shape or value'


@library(scope='SUITE')
class AuthParity:
    def __init__(self):
        self.fixture = Acceptance()
        self.go = None

    @keyword
    def start_parity_stack(self):
        # Go binds :PORT. A loopback-only namespace keeps the oracle local,
        # even when the workstation is connected to a LAN.
        if {name for _, name in socket.if_nameindex()} != {'lo'}:
            raise RuntimeError('run the parity suite inside a fresh loopback-only network namespace')
        zone = os.getenv('KEEPSAVE_PARITY_TIMEZONE', 'Asia/Bangkok')
        if zone not in ('UTC', 'Asia/Bangkok', 'America/New_York'):
            raise ValueError('unsupported fixture timezone')
        self.go_binary = Path(os.environ['KEEPSAVE_GO_TEST_BINARY']).resolve(strict=True)
        self.zone = zone
        self.master = secrets.token_bytes(32)
        self.jwt_secret = secrets.token_hex(32)
        f = self.fixture
        f._create_private_cluster()
        self._start_go()
        f._sql(GRANTS)
        grants_file = Path(__file__).resolve().parents[1] / 'sql/authenticated-read-grants.sql'
        f._sql("\\set reader parity_reader\n" + grants_file.read_text())
        f._start_rust_api('parity_reader', {'KEEPSAVE_RUST_AUTH_READS': '1',
                                            'KEEPSAVE_RUST_RESPONSE_TIMEZONE': zone})
        self._seed()

    def _start_go(self, database='postgres'):
        f = self.fixture
        with socket.socket() as reservation:
            reservation.bind(('127.0.0.1', 0))
            self.go_port = reservation.getsockname()[1]
        # lib/pq gives the authority host precedence over the query parameter.
        # Keep it empty for the Unix socket, and pin PGHOST to that same directory.
        go_url = f'postgresql:///{database}?' + urlencode({
            'user': 'fixture_admin', 'host': str(f.root), 'port': f.pg_port, 'sslmode': 'disable',
            'TimeZone': self.zone})
        env = {**f.env, 'PORT': str(self.go_port), 'DATABASE_URL': go_url, 'PGHOST': str(f.root),
               'MASTER_KEY': base64.b64encode(self.master).decode(),
               'JWT_SECRET': self.jwt_secret, 'JWT_ALG_VERIFY': 'RS256',
               'DB_MAX_OPEN_CONNS': '4', 'DB_MAX_IDLE_CONNS': '1'}
        self.go = subprocess.Popen([str(self.go_binary)], cwd=f.root, env=env, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                   start_new_session=True)
        self.boot_log = tempfile.TemporaryFile(dir=f.root)
        self.ready = threading.Event()
        self.drain = threading.Thread(target=self._drain_boot_output, daemon=True)
        self.drain.start()
        deadline = time.monotonic() + 30
        while self.go.poll() is None and time.monotonic() < deadline:
            try:
                if request(self.go_port, 'GET', '/readyz')[0] == 200:
                    break
            except OSError:
                pass
            time.sleep(0.1)
        else:
            f._stop(self.go, signal.SIGTERM)
            self.drain.join(timeout=2)
            raise RuntimeError('Go startup failed: ' + self._boot_diagnostic())
        self.ready.set()

    def _drain_boot_output(self):
        # Keep at most 32 KiB before readiness in an unlinked, mode-0600 file.
        # Drain subsequent output without storing it once fixture accounts are created.
        remaining = 32 << 10
        for chunk in iter(lambda: self.go.stdout.read1(4096), b''):
            if remaining and not self.ready.is_set():
                saved = chunk[:remaining]
                self.boot_log.write(saved)
                remaining -= len(saved)

    def _boot_diagnostic(self):
        if self.drain.is_alive():
            return 'timeout while collecting startup status'
        self.boot_log.seek(0)
        status = 'process did not reach the readiness endpoint'
        stages = {'failed to load config', 'failed to connect to database', 'connected to database',
                  'failed to run migrations', 'migrations completed successfully',
                  'failed to resolve master key', 'master key resolved', 'failed to load JWT keystore',
                  'JWT signing initialized', 'audit chain verification failed; refusing startup'}
        causes = ('connection refused', 'no such file or directory', 'permission denied',
                  'could not access file', 'could not open extension control file',
                  'is not available', 'already exists', 'invalid port', 'authentication failed')
        for line in self.boot_log.read().splitlines():
            try:
                event = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            if isinstance(event, dict) and event.get('message') in stages:
                status = event['message']
                detail = str(event.get('fields', {}).get('error', '')).lower()
                reason = next((cause for cause in causes if cause in detail), None)
                if reason:
                    status += ' (' + reason + ')'
        return status

    @keyword
    def stop_parity_stack(self):
        try:
            self._stop_go()
        finally:
            self.fixture.remove_private_database()

    def _stop_go(self):
        if self.go is not None:
            self.fixture._stop(self.go, signal.SIGTERM)
            self.drain.join(timeout=2)
            self.go.stdout.close()
            self.boot_log.close()
            self.go = None

    def _go(self, method, path, expected, headers=None, payload=None):
        status, body = request(self.go_port, method, path, headers, payload)
        if status != expected:
            raise AssertionError(f'Go fixture {method} {path} returned HTTP {status}, expected {expected}')
        return body

    def _seed(self):
        self.password = 'Qs!' + secrets.token_hex(18) + '7'
        self.people = {}
        for person in ('alice', 'bob', 'empty'):
            data = self._go('POST', '/api/v1/auth/register', 201, payload=self._credentials(person))
            self.people[person] = (str(uuid.UUID(data['user']['id'])), data['token'])
        self.project_ids = {}
        for label, owner in [('personal', 'alice'), ('assigned', 'alice'),
                             ('private', 'bob'), ('deleted', 'alice')]:
            response = self._go('POST', PROJECTS, 201, bearer(self.people[owner][1]),
                                {'name': label, 'description': 'parity-' + label})
            self.project_ids[label] = str(uuid.UUID(response['project']['id']))
        self._go('DELETE', PROJECTS + '/' + self.project_ids['deleted'], 204,
                 bearer(self.people['alice'][1]))

        # Seed an organization assignment and membership in the oracle's actual schema.
        self.org = str(uuid.uuid4())
        owner = self.people['alice'][0]
        member = self.people['bob'][0]
        assigned = self.project_ids['assigned']
        self.fixture._sql(f"""
            INSERT INTO organizations (id, name, slug, owner_id)
            VALUES ('{self.org}', 'parity-team', 'parity-team', '{owner}');
            INSERT INTO organization_members (organization_id, user_id, role) VALUES
            ('{self.org}', '{owner}', 'admin'), ('{self.org}', '{member}', 'viewer');
            UPDATE projects SET organization_id='{self.org}',
                updated_at=TIMESTAMPTZ '2026-06-10 10:11:12.123450+00' WHERE id='{assigned}';
        """)
        own = self.project_ids['personal']
        self.key = self._go('POST', '/api/v1/api-keys', 201, bearer(self.people['alice'][1]),
                            {'name': 'read-fixture', 'project_id': own, 'scopes': ['read'],
                             'environment': 'alpha'})['raw_key']

    def _credentials(self, person):
        return {'email': f'{person}@example.invalid', 'password': self.password}

    def _login(self, person):
        return self._go('POST', '/api/v1/auth/login', 200, payload=self._credentials(person))['token']

    def _compare(self, path, headers, expected, error=None):
        reference_status, reference = request(self.go_port, 'GET', path, headers)
        actual_status, actual = request(self.fixture.port, 'GET', path, headers)
        # Exception strings must never include request credentials or arbitrary response values.
        if (reference_status, actual_status) != (expected, expected):
            raise AssertionError(f'{path}: expected {expected}, Go {reference_status}, Rust {actual_status}')
        if reference != actual:
            raise AssertionError(f'{path}: HTTP {expected} JSON differs at {mismatch_hint(reference, actual)}')
        if error is not None and reference != error:
            raise AssertionError(f'{path}: unexpected denial envelope for HTTP {expected}')
        logger.info(f'GET {path}: Go {reference_status}, Rust {actual_status}, JSON matched')
        return actual

    def _project_set(self, person, expected):
        body = self._compare(PROJECTS, bearer(self.people[person][1]), 200)
        assert set(body) == {'projects'}
        assert [r['id'] for r in body['projects']] == [self.project_ids[key] for key in expected]
        for row in body['projects']:
            assert row['owner_id'] == self.people[person][0]
            assert set(row) == {'id','name','description','owner_id','allowed_origins',
                                'embed_policy_enabled','created_at','updated_at'}

    @keyword
    def projects_follow_owner_membership_and_deletion(self):
        self._project_set('alice', ['assigned', 'personal'])
        self._project_set('bob', ['private'])
        self._project_set('empty', [])

    @keyword
    def removed_member_immediately_loses_assigned_project(self):
        alice = self.people['alice'][0]
        self.fixture._sql(f"DELETE FROM organization_members WHERE user_id='{alice}' AND organization_id='{self.org}';")
        try:
            self._project_set('alice', ['personal'])
        finally:
            self.fixture._sql(f"INSERT INTO organization_members (organization_id,user_id,role) VALUES ('{self.org}','{alice}','admin');")

    @keyword
    def session_lists_are_isolated_and_identify_current_login(self):
        second = self._login('bob')
        tokens = (self.people['bob'][1], second)
        for token in tokens:
            body = self._compare(SESSIONS, bearer(token), 200)
            assert set(body) == {'sessions'}
            rows = body['sessions']
            assert [r['id'] for r in rows] == [session_id(second), session_id(tokens[0])]
            assert [r['id'] for r in rows if r['current']] == [session_id(token)]
            for row in rows:
                assert set(row) == {'id','current','created_at','expires_at','status','ip_address','user_agent'}
                assert row['status'] == 'active' and row['user_agent'] == 'KeepSave-Robot-Parity'

    @keyword
    def missing_and_invalid_credentials_match(self):
        bad_format = {'error': {'code': 401, 'message': 'invalid authorization format'}}
        missing = {'error': {'code': 401, 'message': 'authorization header required'}}
        for path in READS:
            for headers, error in [({}, missing), ({'X-API-Key': self.key}, missing),
                                   ({'Authorization': 'Basic fixture'}, bad_format),
                                   (bearer('invalid-fixture-token'), INVALID)]:
                self._compare(path, headers, 401, error)
            self._compare(path, {**bearer(self.people['alice'][1]), 'X-API-Key': self.key}, 200)

    @keyword
    def logout_revokes_an_already_used_session(self):
        token = self._login('alice')
        headers = bearer(token)
        for path in READS:
            self._compare(path, headers, 200)
        self._go('POST', '/api/v1/auth/logout', 204, headers)
        for path in READS:
            self._compare(path, headers, 401, INVALID)
        sessions = self._compare(SESSIONS, bearer(self.people['alice'][1]), 200)['sessions']
        assert any(row['id'] == session_id(token) and row['status'] == 'revoked' for row in sessions)

    @keyword
    def revoke_only_the_selected_other_session(self):
        # Keep these logins separate from the other tests' expected session counts.
        person = 'owner-' + uuid.uuid4().hex
        owner = self._go('POST', '/api/v1/auth/register', 201, payload=self._credentials(person))
        other = self._go('POST', '/api/v1/auth/register', 201,
                         payload=self._credentials('other-' + uuid.uuid4().hex))
        caller = bearer(owner['token'])
        foreign = bearer(other['token'])
        target = self._login(person)
        target_id = session_id(target)
        foreign_id = session_id(other['token'])
        owner_id = str(uuid.UUID(owner['user']['id']))
        other_id = str(uuid.UUID(other['user']['id']))

        def check_events(expected):
            # Every change for these two isolated accounts must be attributable
            # to the selected session, in both the audit log and the outbox.
            result = self.fixture._sql(f"""
                SELECT 'audit', user_id, details->>'session_id' FROM audit_log
                WHERE action='auth.session_revoked' AND user_id IN ('{owner_id}', '{other_id}');
                SELECT 'outbox', payload->>'actor_id', payload->'details'->>'session_id' FROM outbox_jobs
                WHERE kind='identity.event' AND payload->>'action'='auth.session_revoked'
                  AND payload->>'actor_id' IN ('{owner_id}', '{other_id}');
            """)
            assert result.stdout.splitlines() == [
                f'{source}|{owner_id}|{target_id}' for source in ('audit', 'outbox')
            ] * expected, 'unexpected session revocation audit or outbox event'

        before = self._compare(SESSIONS, caller, 200)['sessions']
        assert {(s['id'], s['current'], s['status']) for s in before} == {
            (session_id(owner['token']), True, 'active'), (target_id, False, 'active')}
        self._compare(SESSIONS, bearer(target), 200)
        unrelated = self._compare(SESSIONS, foreign, 200)
        self._go('DELETE', f'{SESSIONS}/{foreign_id}', 404, caller)
        assert self._compare(SESSIONS, caller, 200)['sessions'] == before
        assert self._compare(SESSIONS, foreign, 200) == unrelated
        check_events(0)

        after = [dict(row, status='revoked') if row['id'] == target_id else row for row in before]
        for _ in range(2):
            # The Go mutation is idempotent. Both read implementations must see
            # the same committed state after the initial request and the retry.
            self._go('DELETE', f'{SESSIONS}/{target_id}', 204, caller)
            assert self._compare(SESSIONS, caller, 200)['sessions'] == after
            assert self._compare(SESSIONS, foreign, 200) == unrelated
            for path in READS:
                self._compare(path, bearer(target), 401, INVALID)
            check_events(1)

    @keyword
    def expired_or_unbound_sessions_are_denied(self):
        for assignment in ("expires_at=now()-interval '2 seconds'",
                           "expires_at=expires_at+interval '1 second'",
                           "token_hash='" + secrets.token_hex(32) + "'"):
            token = self._login('alice')
            sid = session_id(token)
            self.fixture._sql(f"UPDATE session_tokens SET {assignment} WHERE id='{sid}';")
            for path in READS:
                self._compare(path, bearer(token), 401, INVALID)

    @keyword
    def stored_token_hash_does_not_replace_signature_verification(self):
        token = self._login('alice')
        encoded, signature = token.rsplit('.', 1)
        broken = encoded + '.' + ('B' if signature[0] == 'A' else 'A') + signature[1:]
        # A synthetic row matching the corrupted token isolates the signature check.
        digest = hashlib.sha256(broken.encode('ascii')).hexdigest()
        sid = session_id(token)
        self.fixture._sql(f"UPDATE session_tokens SET token_hash='{digest}' WHERE id='{sid}';")
        for path in READS:
            self._compare(path, bearer(broken), 401, INVALID)
        # Unsupported algorithm and unknown-key headers both take the invalid-token path.
        _, payload, signature = token.split('.')
        for header in [{'alg': 'HS256'}, {'alg': 'RS256', 'kid': 'unregistered-fixture-kid'}]:
            prefix = base64.urlsafe_b64encode(json.dumps(header).encode()).decode().rstrip('=')
            for path in READS:
                self._compare(path, bearer('.'.join((prefix, payload, signature))), 401, INVALID)

    def _issue_agent(self):
        path = PROJECTS + '/' + self.project_ids['personal']
        headers = {'X-API-Key': self.key}
        lease = self._go('POST', path + '/leases', 201, headers,
                         {'environment': 'alpha', 'secret_keys': ['TEST_KEY'], 'duration_minutes': 5})
        minted = self._go('POST', path + '/agent-token', 201, headers,
                          {'lease_id': lease['lease']['id'], 'duration_minutes': 1})
        return path, headers, lease, minted

    @keyword
    def leased_agent_tokens_cannot_list_human_metadata(self):
        path, headers, lease, minted = self._issue_agent()
        denied = {'error': {'code': 403, 'message': 'agent token not permitted for this operation'}}
        for read in READS:
            self._compare(read, bearer(minted['token']), 403, denied)
        self._go('DELETE', path + '/leases/' + str(uuid.UUID(lease['lease']['id'])), 204, headers)
        for read in READS:
            self._compare(read, bearer(minted['token']), 401, INVALID)

    @keyword
    def database_loss_refuses_previously_accepted_human(self):
        headers = bearer(self.people['alice'][1])
        unavailable = {'error': {'code': 503, 'error_code': 'SERVICE_UNAVAILABLE',
                                 'message': 'service temporarily unavailable'}}
        for path in READS:
            self._compare(path, headers, 200)
        self.fixture._stop(self.fixture.database, signal.SIGINT)
        try:
            for path in READS:
                self._compare(path, headers, 503, unavailable)
        finally:
            self.fixture._start_database()
        for path in READS:
            self._compare(path, headers, 200)

    @keyword
    def read_role_excludes_private_columns_and_writes(self):
        token = self.people['alice'][1]
        for method, path in [('POST', '/api/v1/auth/logout'), ('DELETE', SESSIONS + '/' + session_id(token))]:
            status, _, _ = self.fixture._request(path, method, headers=bearer(token))
            assert status == 404, 'read-only API exposed a session mutation'
        self._compare(SESSIONS, bearer(token), 200)
        result = self.fixture._sql("""
            SELECT has_column_privilege(current_user,'jwt_keys','private_key_encrypted','SELECT'),
                   has_column_privilege(current_user,'projects','encrypted_dek','SELECT'),
                   has_column_privilege(current_user,'users','password_hash','SELECT'),
                   has_table_privilege(current_user,'projects','UPDATE'),
                   has_table_privilege(current_user,'session_tokens','UPDATE');
        """, role='parity_reader')
        assert result.stdout.strip() == 'f|f|f|f|f'
