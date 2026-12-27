"""Real first-write comparison on two copies of a private Go-seeded database."""

from concurrent.futures import ThreadPoolExecutor
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import signal
import subprocess
import tempfile
import threading
import time
import uuid

from robot.api import logger
from robot.api.deco import keyword, library

from AuthParity import AuthParity, INVALID, PROJECTS, SESSIONS, bearer, request, session_id

LOGOUT = '/api/v1/auth/logout'
NOT_FOUND = {'error': {'code': 404, 'error_code': 'NOT_FOUND', 'message': 'not found'}}
UNAUTHORIZED = {'error': {'code': 401, 'error_code': 'UNAUTHORIZED', 'message': 'authentication required'}}
INTERNAL = {'error': {'code': 500, 'error_code': 'INTERNAL', 'message': 'internal error'}}
ACTION = 'auth.session_revoked'

# Compare durable effects, including complete revocation payloads and HMAC hashes.
# Row/job UUIDs and commit timestamps are generated independently by each writer.
STATE = """
SELECT jsonb_build_object(
    'sessions', (SELECT jsonb_object_agg(id, revoked) FROM session_tokens),
    'head', (SELECT entry_hash FROM audit_chain_head WHERE id=1),
    'revision', (SELECT revision FROM audit_chain_head WHERE id=1),
    'audit_count', (SELECT count(*) FROM audit_log),
    'job_count', (SELECT count(*) FROM outbox_jobs),
    'audit', (SELECT COALESCE(jsonb_agg(
        jsonb_build_array(user_id, project_id, environment, details, ip_address, prev_hash, entry_hash)
        ORDER BY entry_hash), '[]') FROM audit_log WHERE action='auth.session_revoked'),
    'jobs', (SELECT COALESCE(jsonb_agg(
        jsonb_build_array(kind, payload, effect, max_attempts, status, attempt, fence)
        ORDER BY payload), '[]') FROM outbox_jobs WHERE payload->>'action'='auth.session_revoked')
);
"""


@library(scope='SUITE')
class RevocationParity(AuthParity):
    @keyword
    def start_revocation_stack(self):
        self.cloned = False
        self.start_parity_stack()
        f = self.fixture
        self.actor, token = self.people['alice']
        self.caller = bearer(token)
        self.targets = {case: self._login('alice') for case in (
            'selected', 'logout', 'self', 'expired', 'audit', 'outbox', 'concurrent', 'mixed',
            'waiting', 'survivor', 'inactive', 'independent', 'metadata',
        )}
        self.bob_target = self._login('bob')
        self._go('POST', LOGOUT, 204, bearer(self.targets['inactive']))
        self.agent = self._issue_agent()[3]['token']
        # Go's audit encoder escapes HTML, Unicode separators and control
        # characters. Include a real mixed-history event for startup verification.
        self._go('PUT', PROJECTS + '/' + self.project_ids['personal'], 200, self.caller,
                 {'name': 'Robot <A&B> – รายงาน\u2028end', 'description': 'synthetic'})
        expired = session_id(self.targets['expired'])
        f._sql(f"UPDATE session_tokens SET expires_at=now()-interval '1 day' WHERE id='{expired}';")

        # The combined profile must deny the same live Go-created journal
        # entry to a newly revoked caller, on both copies of the database.
        self.detail = PROJECTS + '/' + self.project_ids['personal']
        item = self._go('POST', self.detail + '/secrets', 201, self.caller, {
            'key': 'PROFILE_CHECK', 'environment': 'alpha', 'value': secrets.token_hex(24),
        })['secret']['id']
        self.history = self.detail + '/secrets/' + str(uuid.UUID(item)) + '/versions'

        # Clone before either writer receives a revocation request. The same
        # credentials, target IDs, timestamps and starting chain are valid in both.
        f.stop_public_api()
        self._stop_go()
        f._sql("\\connect template1\nCREATE DATABASE go_reference TEMPLATE postgres;")
        f._sql("CREATE ROLE parity_writer LOGIN; GRANT CONNECT ON DATABASE postgres TO parity_writer;")
        grants = Path(__file__).resolve().parents[1] / 'sql/session-revocation-grants.sql'
        f._sql("\\set writer parity_writer\n" + grants.read_text())
        self._start_go('go_reference')

        self.key_file = f.root / 'audit.key'
        key = hmac.digest(self.master, b'keepsave/audit-chain/v1', hashlib.sha256)
        with os.fdopen(os.open(self.key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as file:
            file.write(key)
        self.writer_env = {
            'KEEPSAVE_RUST_AUTH_READS': '1',
            'KEEPSAVE_RUST_RESPONSE_TIMEZONE': self.zone,
            'KEEPSAVE_RUST_SESSION_REVOCATION': '1',
            'KEEPSAVE_RUST_WRITER_DATABASE_URL': f._database_url('parity_writer'),
            'KEEPSAVE_RUST_AUDIT_KEY_FILE': str(self.key_file),
        }
        f._start_rust_api('parity_reader', self.writer_env)
        assert self._same_state()['head'], 'expected an existing Go audit chain'
        self._compare(SESSIONS, self.caller, 200)
        self.cloned = True

    @keyword
    def stop_revocation_stack(self):
        try:
            if self.cloned:
                # The unmodified Go bootstrap verifies all links and the durable head.
                self._stop_go()
                self._start_go('postgres')
                self._go('GET', SESSIONS, 200, self.caller)
                logger.info('Go restarted on the Rust database and accepted the final audit chain.')
        finally:
            self.stop_parity_stack()

    def _both_sql(self, sql):
        for db in ('postgres', 'go_reference'):
            self.fixture._sql(f'\\connect {db}\n' + sql)

    def _same_state(self):
        go, rust = [
            json.loads(self.fixture._sql(f'\\connect {db}\n' + STATE).stdout)
            for db in ('go_reference', 'postgres')
        ]
        for field in go:
            if go[field] != rust[field]:
                raise AssertionError('Go and Rust differ in persisted ' + field)
        return go

    def _check_effect(self, before, changed=None):
        after = self._same_state()
        if changed is None:
            assert after == before, 'failed or idempotent operation changed durable state'
            return
        details = {'session_id': changed}
        assert before['sessions'][changed] is False
        assert after['sessions'] == {**before['sessions'], changed: True}, 'wrong session revoked'
        assert after['revision'] == before['revision'] + 1 and after['head'] != before['head']
        assert after['audit_count'] == before['audit_count'] + 1
        assert after['job_count'] == before['job_count'] + 1
        event = [self.actor, None, '', details, '127.0.0.1', before['head'], after['head']]
        payload = {'actor_id': self.actor, 'action': ACTION, 'details': details}
        job = ['identity.event', payload, 'local', 5, 'pending', 0, 0]
        for field, expected in [('audit', event), ('jobs', job)]:
            assert expected in after[field], f'wrong {field} event or HMAC linkage'
            after[field].remove(expected)
            assert after[field] == before[field], f'unexpected additional {field} change'

    def _compare_mutation(self, method, path, headers, status, body=None, changed=None):
        before = self._same_state()
        for implementation, port in [('Go', self.go_port), ('Rust', self.fixture.port)]:
            actual, result = request(port, method, path, headers)
            if actual != status or result != body:
                raise AssertionError(f'{implementation} {method} expected {status}, got {actual}; '
                                     f'body matched: {result == body}')
        self._check_effect(before, changed)
        logger.info(f'{method} session: Go {status}, Rust {status}, response and durable state matched')

    @keyword
    def session_mutations_require_current_ownership(self):
        target = session_id(self.targets['selected'])
        foreign = session_id(self.people['bob'][1])
        for invalid in (foreign, str(uuid.uuid4()), 'bad-id'):
            self._compare_mutation('DELETE', SESSIONS + '/' + invalid, self.caller, 404, NOT_FOUND)
        self._compare_mutation('DELETE', SESSIONS + '/' + str(uuid.UUID(int=0)), self.caller,
                               401, UNAUTHORIZED)
        missing = {'error': {'code': 401, 'message': 'authorization header required'}}
        forbidden = {'error': {'code': 403, 'message': 'agent token not permitted for this operation'}}
        for method, path in [('DELETE', SESSIONS + '/' + target), ('POST', LOGOUT)]:
            for headers, status, body in (
                ({}, 401, missing),
                ({'X-API-Key': self.key}, 401, missing),
                (bearer('invalid-token'), 401, INVALID),
                (bearer(self.targets['expired']), 401, INVALID),
                (bearer(self.agent), 403, forbidden),
            ):
                self._compare_mutation(method, path, headers, status, body)
        self._compare(SESSIONS, bearer(self.people['bob'][1]), 200)

    @keyword
    def selected_revocation_commits_once_and_survives_retry(self):
        token = self.targets['selected']
        target = session_id(token)
        self._compare(SESSIONS, bearer(token), 200)
        headers = {**self.caller, 'X-API-Key': self.key, 'X-Forwarded-For': '192.0.2.99'}
        self._compare_mutation('DELETE', SESSIONS + '/' + target, headers, 204, changed=target)
        self._compare_mutation('DELETE', SESSIONS + '/' + target, headers, 204)
        for path in (PROJECTS, SESSIONS):
            self._compare(path, bearer(token), 401, INVALID)
            self._compare(path, self.caller, 200)
        self._compare(SESSIONS, bearer(self.people['bob'][1]), 200)

    @keyword
    def logout_and_self_delete_deny_later_use(self):
        for case in ('logout', 'self'):
            token = self.targets[case]
            target = session_id(token)
            headers = bearer(token)
            method, path = ('POST', LOGOUT) if case == 'logout' else ('DELETE', SESSIONS + '/' + target)
            self._compare_mutation(method, path, headers, 204, changed=target)
            self._compare_mutation(method, path, headers, 401, INVALID)
            self._compare_mutation('DELETE', SESSIONS + '/' + session_id(self.people['alice'][1]),
                                   headers, 401, INVALID)
            self._compare(SESSIONS, headers, 401, INVALID)
            self._compare(SESSIONS, self.caller, 200)

    @keyword
    def required_event_failure_rolls_back_the_session_and_head(self):
        # NOT VALID leaves previously accepted events intact; new writes must pass.
        for case, table, action in (('audit', 'audit_log', 'action'),
                                    ('outbox', 'outbox_jobs', "payload->>'action'")):
            token = self.targets[case]
            target = session_id(token)
            path = SESSIONS + '/' + target
            self._both_sql(f"ALTER TABLE {table} ADD CONSTRAINT injected_failure "
                           f"CHECK ({action} IS DISTINCT FROM '{ACTION}') NOT VALID;")
            try:
                self._compare_mutation('DELETE', path, self.caller, 500, INTERNAL)
                self._compare(SESSIONS, bearer(token), 200)
            finally:
                self._both_sql(f'ALTER TABLE {table} DROP CONSTRAINT injected_failure;')
            self._compare_mutation('DELETE', path, self.caller, 204, changed=target)
            self._compare(SESSIONS, bearer(token), 401, INVALID)

    @keyword
    def concurrent_duplicates_preserve_one_commit_across_writers(self):
        def race(ports, path):
            start = threading.Barrier(2, timeout=5)

            def send(port):
                start.wait()
                return request(port, 'DELETE', path, self.caller)

            with ThreadPoolExecutor(max_workers=2) as pair:
                assert list(pair.map(send, ports)) == [(204, None), (204, None)], 'duplicate revoke failed'

        for case in ('concurrent', 'mixed'):
            before = self._same_state()
            target = session_id(self.targets[case])
            path = SESSIONS + '/' + target
            race([self.go_port, self.go_port], path)
            if case == 'concurrent':
                race([self.fixture.port, self.fixture.port], path)
            else:
                self._stop_go()
                self._start_go('postgres')
                try:
                    race([self.go_port, self.fixture.port], path)
                finally:
                    self._stop_go()
                    self._start_go('go_reference')
            self._check_effect(before, target)
            self._compare(SESSIONS, bearer(self.targets[case]), 401, INVALID)
            logger.info(f'{case} duplicate DELETEs returned 204 with one matching audit and outbox change')

    @keyword
    def distinct_actors_share_one_chain_across_go_and_rust(self):
        before = self._same_state()
        targets = {
            session_id(self.targets['independent']): self.caller,
            session_id(self.bob_target): bearer(self.people['bob'][1]),
        }
        # Separate users have separate subject locks. Both writers must still
        # append under the single audit head, regardless of scheduling order.
        self._stop_go()
        self._start_go('postgres')
        gate = threading.Barrier(2, timeout=5)

        def send(item):
            port, target = item
            gate.wait()
            return request(port, 'DELETE', SESSIONS + '/' + target, targets[target])

        try:
            with ThreadPoolExecutor(max_workers=2) as pool:
                calls = zip((self.fixture.port, self.go_port), targets)
                assert list(pool.map(send, calls)) == [(204, None), (204, None)]
        finally:
            self._stop_go()
            self._start_go('go_reference')

        # Replay the observed serialization order on the untouched Go copy.
        # No wall clock or event UUID participates in the HMAC comparison.
        state = json.loads(self.fixture._sql(STATE).stdout)
        links = {row[-2]: row for row in state['audit'] if row not in before['audit']}
        tip = before['head']
        seen = set()
        assert len(links) == 2
        for _ in range(2):
            assert tip in links, 'new audit rows did not form a continuous chain'
            row = links.pop(tip)
            target = row[3]['session_id']
            assert target in targets and target not in seen
            self._go('DELETE', SESSIONS + '/' + target, 204, targets[target])
            seen.add(target)
            tip = row[-1]
        assert seen == targets.keys() and tip == state['head']
        after = self._same_state()
        assert after['revision'] == before['revision'] + 2
        assert after['job_count'] == before['job_count'] + 2
        assert after['sessions'] == {**before['sessions'], **dict.fromkeys(targets, True)}
        self._compare(SESSIONS, bearer(self.bob_target), 401, INVALID)
        self._compare(SESSIONS, bearer(self.targets['independent']), 401, INVALID)
        logger.info('Two independent writers appended contiguous events matching the serial Go reference.')

    @keyword
    def combined_profile_denies_revoked_metadata_reads(self):
        f = self.fixture
        f.stop_public_api()
        grants = Path(__file__).resolve().parents[1] / 'sql/project-metadata-grants.sql'
        f._sql("\\set reader parity_reader\n" + grants.read_text())
        f._start_rust_api('parity_reader', {**self.writer_env, 'KEEPSAVE_RUST_PROJECT_METADATA': '1'})
        f._json('/readyz', 200)
        token = self.targets['metadata']
        target = session_id(token)
        for path in (self.detail, self.history):
            self._compare(path, bearer(token), 200)
        self._compare_mutation('DELETE', SESSIONS + '/' + target, self.caller, 204, changed=target)
        for path in (self.detail, self.history):
            self._compare(path, bearer(token), 401, INVALID)
            self._compare(path, self.caller, 200)
        self._compare(self.history, {'X-API-Key': self.key}, 200)
        self._same_state()

    @keyword
    def outage_prevents_revocation_without_losing_the_session(self):
        before = self._same_state()
        f = self.fixture
        f._stop(f.database, signal.SIGINT)
        unavailable = {'error': {'code': 503, 'error_code': 'SERVICE_UNAVAILABLE',
                                 'message': 'service temporarily unavailable'}}
        target = session_id(self.targets['survivor'])
        try:
            for method, path in [('DELETE', SESSIONS + '/' + target), ('POST', LOGOUT)]:
                for port in (self.go_port, f.port):
                    assert request(port, method, path, self.caller) == (503, unavailable)
                logger.info(f'{method} session: Go 503, Rust 503, database unavailable')
        finally:
            f._start_database()
        f._json('/readyz', 200)
        self._check_effect(before)
        self._compare(SESSIONS, self.caller, 200)
        self._compare(SESSIONS, bearer(self.targets['survivor']), 200)

    @keyword
    def waiting_revoke_rechecks_caller_after_logout(self):
        token = self.targets['waiting']
        path = SESSIONS + '/' + session_id(self.targets['survivor'])
        before = self._same_state()
        for db, port in [('go_reference', self.go_port), ('postgres', self.fixture.port)]:
            self._queue_behind_logout(db, port, bearer(token), path)
        self._check_effect(before, session_id(token))
        self._compare(SESSIONS, bearer(token), 401, INVALID)
        self._compare(SESSIONS, bearer(self.targets['survivor']), 200)

    def _queue_behind_logout(self, db, port, headers, path):
        # Hold only the final audit barrier. Starting logout first makes the
        # subsequent DELETE wait on its subject lock after passing JWT checks.
        # Verify both lock edges, rather than assuming a sleep ordered them.
        f = self.fixture
        marker = 'ks_wait_' + uuid.uuid4().hex

        def wait_for_depth(depth):
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                state = f._sql(f"""
                    WITH RECURSIVE chain(pid, depth) AS (
                      SELECT pid, 0 FROM pg_stat_activity WHERE application_name='{marker}'
                        AND state='idle in transaction' AND query LIKE 'SELECT id FROM audit_chain_head%'
                      UNION ALL
                      SELECT a.pid, c.depth + 1 FROM chain c, pg_stat_activity a
                      WHERE c.depth < {depth} AND c.pid = ANY(pg_blocking_pids(a.pid))
                    ) SELECT EXISTS(SELECT 1 FROM chain WHERE depth={depth});
                """)
                if state.stdout.strip() == 't':
                    return
                time.sleep(0.01)
            raise AssertionError(f'{db}: expected lock chain at depth {depth}')

        args = [f._pg('psql'), '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', str(f.root),
                '-p', str(f.pg_port), '-U', 'fixture_admin', '-d', db]
        with ThreadPoolExecutor(max_workers=2) as clients, subprocess.Popen(
            args, cwd=f.root, env=f.env, stdin=subprocess.PIPE, text=True,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        ) as locker:
            try:
                locker.stdin.write(f"BEGIN; SET LOCAL application_name='{marker}'; "
                                   "SET LOCAL idle_in_transaction_session_timeout='6s'; "
                                   "SELECT id FROM audit_chain_head WHERE id=1 FOR UPDATE;\n")
                locker.stdin.flush()
                wait_for_depth(0)
                logout = clients.submit(request, port, 'POST', LOGOUT, headers)
                wait_for_depth(1)
                revoke = clients.submit(request, port, 'DELETE', path, headers)
                wait_for_depth(2)
            finally:
                # EOF releases the fixture's read lock, including on failure.
                locker.stdin.close()
                locker.wait(timeout=5)
            assert logout.result(timeout=8) == (204, None), f'{db}: queued logout failed'
            assert revoke.result(timeout=8) == (401, UNAUTHORIZED), f'{db}: queued request retained authority'
        logger.info(f'{db}: observed both waiting requests; logout 204, queued revoke 401')

    @keyword
    def reader_and_writer_have_separate_limited_grants(self):
        f = self.fixture
        prohibited = f._sql("""
            SELECT bool_or(has_any_column_privilege(current_user, tbl, 'INSERT,UPDATE')
                           OR has_table_privilege(current_user, tbl, 'DELETE'))
            FROM unnest(ARRAY['users','session_tokens','audit_log','outbox_jobs']) AS t(tbl);
        """, role='parity_writer')
        assert prohibited.stdout.strip() == 'f', 'writer can modify base tables directly'
        denied = f._sql("SELECT * FROM keepsave_revoke.lock_targets("
                        "gen_random_uuid(),gen_random_uuid(),gen_random_uuid());",
                        role='parity_reader', check=False)
        assert denied.returncode and 'permission denied' in denied.stderr, 'reader can acquire writer locks'
        target = session_id(self.targets['inactive'])
        before = self._same_state()
        assert before['sessions'][target] is True
        updated = f._sql(f"UPDATE keepsave_revoke.active_sessions SET revoked=false "
                         f"WHERE id='{target}' RETURNING id;", role='parity_writer')
        assert not updated.stdout.strip(), 'writer reactivated a revoked login'
        self._check_effect(before)

    def _refuse_startup(self, case, reason, **overrides):
        f = self.fixture
        env = {**f.env, **self.writer_env, 'KEEPSAVE_RUST_LISTEN': '127.0.0.1:0',
               'KEEPSAVE_RUST_DATABASE_URL': f._database_url('parity_reader'), **overrides}
        try:
            result = subprocess.run([str(f.binary)], env=env, cwd=f.root, timeout=10,
                                    stdin=subprocess.DEVNULL, capture_output=True)
        except subprocess.TimeoutExpired:
            raise AssertionError(f'{case}: writer did not refuse startup in time') from None
        assert result.returncode > 0 and b'LISTENING' not in result.stdout, f'{case}: writer did not refuse startup'
        assert result.stderr.strip() == reason.encode(), f'{case}: unexpected startup failure reason'
        logger.info(f'{case}: refused before listening with the expected error')

    @keyword
    def wrong_audit_key_cannot_enable_the_writer(self):
        before = self._same_state()
        invalid = 'expected a private, owner-only 32-byte audit key file'
        with tempfile.TemporaryDirectory(dir=self.fixture.root) as private:
            key = Path(private) / 'candidate.key'
            self._refuse_startup('missing key file', invalid, KEEPSAVE_RUST_AUDIT_KEY_FILE=str(key))
            key.symlink_to(self.key_file)
            self._refuse_startup('symlink key file', invalid, KEEPSAVE_RUST_AUDIT_KEY_FILE=str(key))
            key.unlink()
            # Use an unrelated synthetic key for all permission and size checks.
            key.write_bytes(secrets.token_bytes(32))
            key.chmod(0o644)
            self._refuse_startup('world-readable key file', invalid, KEEPSAVE_RUST_AUDIT_KEY_FILE=str(key))
            key.chmod(0o600)
            self._refuse_startup('wrong key', 'audit chain verification failed',
                                 KEEPSAVE_RUST_AUDIT_KEY_FILE=str(key))
            key.write_bytes(b'short')
            self._refuse_startup('short key file', invalid, KEEPSAVE_RUST_AUDIT_KEY_FILE=str(key))
        self._check_effect(before)

    @keyword
    def writer_startup_requires_the_right_database_and_privileges(self):
        f = self.fixture
        before = self._same_state()
        privileges = 'session writer privileges are invalid'
        wrong_db = f._database_url('parity_writer').replace('/postgres?', '/go_reference?')
        self._refuse_startup('different database',
                             'the reader and writer need separate logins to the same local database',
                             KEEPSAVE_RUST_WRITER_DATABASE_URL=wrong_db)
        self._refuse_startup('superuser writer', privileges,
                             KEEPSAVE_RUST_WRITER_DATABASE_URL=f._database_url('fixture_admin'))
        self._refuse_startup('superuser reader', privileges,
                             KEEPSAVE_RUST_DATABASE_URL=f._database_url('fixture_admin'))
        self._refuse_startup('shared service login',
                             'the reader and writer need separate logins to the same local database',
                             KEEPSAVE_RUST_WRITER_DATABASE_URL=f._database_url('parity_reader'))
        self._refuse_startup('write switch without reads',
                             'session revocation requires authenticated reads',
                             KEEPSAVE_RUST_AUTH_READS='0')
        for grant in ('INSERT ON keepsave_revoke.identity_jobs',
                      'SELECT (entry_hash) ON public.audit_chain_head',
                      'SELECT (id) ON public.audit_chain_head'):
            f._sql(f'REVOKE {grant} FROM parity_writer;')
            try:
                f._json('/healthz', 200)
                body, _ = f._json('/readyz', 503)
                assert body == {'status': 'unavailable', 'database': 'connected',
                                'session_revocation': 'unavailable'}
                self._refuse_startup('missing grant ' + grant, privileges)
            finally:
                f._sql(f'GRANT {grant} TO parity_writer;')
            f._json('/readyz', 200)
        self._check_effect(before)

    @keyword
    def earlier_audit_damage_is_detected_and_restoration_recovers(self):
        f = self.fixture
        before = self._same_state()
        # Choose a non-tip row without this fixture-only field. The exact
        # original JSONB value is recovered by removing only that field.
        row = f._sql("""
            SELECT id FROM audit_log WHERE entry_hash IS NOT NULL
              AND entry_hash <> (SELECT entry_hash FROM audit_chain_head WHERE id=1)
              AND jsonb_typeof(details)='object' AND NOT (details ? 'fixture_damage')
            ORDER BY created_at, id LIMIT 1;
        """)
        entry = str(uuid.UUID(row.stdout.strip()))
        try:
            f._sql(f"""UPDATE audit_log SET details=details || jsonb_build_object('fixture_damage',true)
                       WHERE id='{entry}';""")
            tip = f._sql('SELECT entry_hash FROM audit_chain_head WHERE id=1;')
            assert tip.stdout.strip() == before['head'], 'fixture changed the audit head'
            self._refuse_startup('damaged historical audit', 'audit chain verification failed')
        finally:
            f._sql(f"UPDATE audit_log SET details=details - 'fixture_damage' WHERE id='{entry}';")
        self._check_effect(before)
        # Re-open the writer from the repaired database. Suite teardown also
        # requires the unmodified Go server to accept this same chain.
        f.stop_public_api()
        f._start_rust_api('parity_reader', self.writer_env)
        self._compare(SESSIONS, self.caller, 200)
