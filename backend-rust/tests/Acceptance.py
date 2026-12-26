"""Isolated real-PostgreSQL and HTTP fixture for the Rust public API suite."""

import http.client
import json
import os
from pathlib import Path
import re
import selectors
import signal
import subprocess
import tempfile
import time
from urllib.parse import urlencode

from robot.api.deco import keyword, library


REPO = Path(__file__).resolve().parents[2]
SPEC = REPO / "backend/internal/api/openapi/core.json"
ENABLED = "550e8400-e29b-41d4-a716-446655440001"
DISABLED = "550e8400-e29b-41d4-a716-446655440002"
DELETED = "550e8400-e29b-41d4-a716-446655440003"
MISSING = "550e8400-e29b-41d4-a716-446655440004"
WILDCARDS = "550e8400-e29b-41d4-a716-446655440005"
EMBED = "/api/v1/embed-config/"
SCHEMA = f"""
CREATE TABLE projects (
    id uuid PRIMARY KEY, allowed_origins text[] NOT NULL,
    embed_policy_enabled boolean NOT NULL, deleted_at timestamptz,
    encrypted_dek bytea NOT NULL DEFAULT 'synthetic-test-column'
);
INSERT INTO projects (id, allowed_origins, embed_policy_enabled, deleted_at) VALUES
    ('{ENABLED}', ARRAY['https://one.example','*','https://two.example'], true, NULL),
    ('{DISABLED}', ARRAY['https://one.example'], false, NULL),
    ('{DELETED}', ARRAY['https://one.example'], true, now()),
    ('{WILDCARDS}', ARRAY['*'], true, NULL);
CREATE ROLE embed_reader LOGIN;
REVOKE ALL ON DATABASE postgres FROM PUBLIC;
GRANT CONNECT ON DATABASE postgres TO embed_reader;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO embed_reader;
GRANT SELECT (id, allowed_origins, embed_policy_enabled, deleted_at) ON projects TO embed_reader;
"""


@library(scope="SUITE")
class Acceptance:
    def __init__(self):
        self.temp = None
        self.database = None
        self.api = None
        self.pg_port = 5432  # This socket lives inside the suite's private directory.
        self.max_connections = 12

    def _pg(self, name):
        return str(self.pg_bin / name)

    def _run(self, args, **kwargs):
        return subprocess.run(args, cwd=self.root, env=self.env, capture_output=True,
                              text=True, timeout=25, **kwargs)

    def _sql(self, query, role="fixture_admin", check=True):
        return self._run([self._pg('psql'), '-X', '-qAt', '-v', 'ON_ERROR_STOP=1',
                          '-h', str(self.root), '-p', str(self.pg_port), '-U', role,
                          '-d', 'postgres'], input=query, check=check)

    @keyword
    def create_private_database(self):
        self._create_private_cluster()
        self._sql(SCHEMA)

    def _create_private_cluster(self):
        """Start a fresh PG with no TCP listener, using explicit local binaries."""
        self.pg_bin = Path(os.environ['PG_BIN']).resolve(strict=True)
        self.binary = Path(os.environ['KEEPSAVE_RUST_TEST_BINARY']).resolve(strict=True)
        self.temp = tempfile.TemporaryDirectory(prefix='ks-rust-pg-')
        self.root = Path(self.temp.name)
        self.data = self.root / 'data'
        # In particular, psql and the app must never inherit operator PG*, DB URL,
        # credentials, HOME, HTTP proxy or cloud settings from the invoking shell.
        self.env = {'HOME': str(self.root), 'PATH': os.defpath, 'LC_ALL': 'C',
                    'PGCONNECT_TIMEOUT': '2', 'PGPASSFILE': str(self.root / 'no-pgpass')}
        init = [self._pg('initdb'), '-D', str(self.data), '-U', 'fixture_admin',
                '--auth-local=trust', '--auth-host=reject', '--no-locale', '-E', 'UTF8']
        if os.getenv('PG_SHARE'):
            init.extend(['-L', str(Path(os.environ['PG_SHARE']).resolve(strict=True))])
        result = self._run(init)
        if result.returncode:
            raise RuntimeError('initdb failed: ' + result.stderr[-1000:])
        self._start_database()

    def _start_database(self):
        with (self.root / 'postgres.log').open('ab') as output:
            self.database = subprocess.Popen([
                self._pg('postgres'), '-D', str(self.data), '-k', str(self.root),
                '-p', str(self.pg_port), '-c', 'listen_addresses=',
                '-c', 'unix_socket_permissions=0700', '-c', 'shared_buffers=16MB',
                '-c', f'max_connections={self.max_connections}', '-c', 'max_wal_senders=0',
                '-c', 'logging_collector=off'], cwd=self.root, env=self.env,
                stdout=output, stderr=output, start_new_session=True)
        end = time.monotonic() + 15
        while self.database.poll() is None and time.monotonic() < end:
            if self._sql('SELECT 1;', check=False).returncode == 0:
                return
            time.sleep(0.1)
        diagnostic = (self.root / 'postgres.log').read_bytes()[-1000:].decode(errors='replace')
        raise RuntimeError('private PostgreSQL startup failed: ' + diagnostic)

    @keyword
    def start_public_api(self):
        self._start_rust_api('embed_reader', {})

    def _database_url(self, role):
        return f'postgresql://{role}@localhost/postgres?' + urlencode({
            'host': str(self.root), 'port': self.pg_port, 'sslmode': 'disable'})

    def _start_rust_api(self, role, extra_env):
        env = {**self.env, **extra_env, 'KEEPSAVE_RUST_LISTEN': '127.0.0.1:0',
               'CORS_ORIGINS': 'https://widget.example',
               'KEEPSAVE_RUST_DATABASE_URL': self._database_url(role)}
        self.api = subprocess.Popen([str(self.binary)], cwd=self.root, env=env,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    start_new_session=True)
        with selectors.DefaultSelector() as selector:
            selector.register(self.api.stdout, selectors.EVENT_READ)
            if not selector.select(timeout=10):
                raise AssertionError('public API startup message timed out')
            line = self.api.stdout.readline(120).decode('utf-8').rstrip()
        match = re.fullmatch(r'LISTENING http://127\.0\.0\.1:(\d+)', line)
        if not match:
            raise AssertionError('public API did not announce a loopback listener')
        self.port = int(match[1])

    def _stop(self, process, sig):
        if process is None or process.poll() is not None:
            return
        process.send_signal(sig)
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=3)

    @keyword
    def stop_public_api(self):
        process, self.api = self.api, None
        if process is not None:
            try:
                self._stop(process, signal.SIGTERM)
                if process.returncode != 0:
                    raise AssertionError(f'API exited with {process.returncode} on shutdown')
            finally:
                process.stdout.close()

    @keyword
    def remove_private_database(self):
        try:
            self.stop_public_api()
        finally:
            self._stop(self.database, signal.SIGINT)
            self.database = None
            if self.temp is not None:
                self.temp.cleanup()

    def _request(self, path, method='GET', headers=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=8)
        try:
            conn.request(method, path, headers=headers or {})
            resp = conn.getresponse()
            size_limit = max(SPEC.stat().st_size, 4096) if path == '/api/docs' else 4096
            raw = resp.read(size_limit + 1)
            assert len(raw) <= size_limit, f'oversized {path} response'
            return resp.status, resp.headers, raw
        finally:
            conn.close()

    def _json(self, path, status, headers=None):
        actual, response_headers, raw = self._request(path, headers=headers)
        assert actual == status, f'{path} returned {actual}, expected {status}'
        assert response_headers.get_content_type() == 'application/json'
        return json.loads(raw), response_headers

    @keyword
    def liveness_and_readiness_match_contract(self):
        version = json.loads(SPEC.read_bytes())['info']['version']
        for path, expected in [('/healthz', {'status': 'ok'}),
                               ('/readyz', {'status': 'ready', 'database': 'connected'})]:
            body, _ = self._json(path, 200)
            uptime = body.pop('uptime')
            assert isinstance(uptime, str) and uptime
            assert body == {**expected, 'version': version}

    @keyword
    def docs_match_canonical_bytes(self):
        status, headers, raw = self._request('/api/docs')
        assert status == 200
        assert headers.get_content_type() == 'application/json'
        assert raw == SPEC.read_bytes(), 'OpenAPI response differs from the core contract'

    @keyword
    def enabled_projects_expose_only_public_origin_fields(self):
        for project, origins in [(ENABLED, ['https://one.example', 'https://two.example']),
                                 (WILDCARDS, [])]:
            body, _ = self._json(EMBED + project, 200)
            assert body == {'project_id': project, 'allowed_origins': origins,
                            'embed_policy_enabled': True}

    @keyword
    def browser_origins_receive_only_configured_access(self):
        for origin, allowed in [('https://widget.example', True), ('https://other.example', False)]:
            _, headers = self._json(EMBED + ENABLED, 200, headers={'Origin': origin})
            assert headers.get('Access-Control-Allow-Origin') == (origin if allowed else None)
            assert 'Origin' in headers.get('Vary', '')
            assert 'no-store' in headers.get('Cache-Control', '')
            assert headers.get('X-Content-Type-Options') == 'nosniff'
        status, headers, raw = self._request(EMBED + ENABLED, 'OPTIONS',
            {'Origin': 'https://widget.example', 'Access-Control-Request-Method': 'GET'})
        assert status == 204 and not raw
        assert 'GET' in headers.get('Access-Control-Allow-Methods', '')

    @keyword
    def canonical_get_urls_preserve_queries(self):
        for path in ['/healthz', '/readyz', '/api/docs', EMBED + ENABLED]:
            status, headers, _ = self._request(path + '/?format=a%2Fb')
            assert status == 301
            assert headers['location'] == path + '?format=a%2Fb'
        assert self._request('/api/unregistered/')[0] == 404

    @keyword
    def hidden_projects_have_identical_responses(self):
        responses = [self._request(EMBED + project) for project in (DISABLED, DELETED, MISSING)]
        for status, _, body in responses:
            assert status == 404
            assert body == responses[0][2], 'hidden-project response bodies differ'
            assert json.loads(body) == {'error': {'code': 404, 'message': 'embed config not found'}}

    @keyword
    def malformed_requests_consume_the_peer_burst(self):
        for i in range(10):
            body, _ = self._json(EMBED + ('%FF' if i == 0 else 'bad-uuid'), 400,
                                 headers={'X-Forwarded-For': f'192.0.2.{i + 1}'})
            assert body == {'error': {'code': 400, 'message': 'invalid project id'}}
        body, headers = self._json(EMBED + 'bad-uuid', 429,
                                   headers={'X-Forwarded-For': '192.0.2.240'})
        assert body == {'error': 'rate limit exceeded, please retry later'}
        assert headers['Retry-After'] == '1'
        self._json('/healthz', 200)

    @keyword
    def private_routes_and_writes_are_unavailable(self):
        for method, path in [('GET', '/api/v1/projects'), ('POST', '/api/v1/auth/login'),
                             ('PUT', '/api/v1/projects/' + ENABLED + '/embed-config'),
                             ('POST', '/mcp')]:
            status, _, _ = self._request(path, method)
            assert status == 404, f'{method} {path} returned {status}'
        assert self._request(EMBED + ENABLED, 'PUT')[0] in (404, 405)
        result = self._sql("SELECT has_column_privilege(current_user, 'projects', 'encrypted_dek', 'SELECT'), "
                           "has_table_privilege(current_user, 'projects', 'UPDATE');", role='embed_reader')
        assert result.stdout.strip() == 'f|f'

    @keyword
    def database_outage_preserves_liveness_and_generic_responses(self):
        self._stop(self.database, signal.SIGINT)
        try:
            body, _ = self._json('/readyz', 503)
            assert body == {'status': 'unavailable', 'database': 'disconnected'}
            body, _ = self._json(EMBED + ENABLED, 404)
            assert body == {'error': {'code': 404, 'message': 'embed config not found'}}
            self._json('/healthz', 200)
        finally:
            self._start_database()
        self._json('/readyz', 200)
