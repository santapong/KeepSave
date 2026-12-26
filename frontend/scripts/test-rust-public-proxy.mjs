import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createServer as createVite } from 'vite'

const frontend = fileURLToPath(new URL('../', import.meta.url))
const fixtureHeaders = {
  authorization: 'Bearer synthetic-test-marker',
  cookie: 'session=synthetic-test-marker',
  'x-api-key': 'synthetic-test-marker',
  'x-forwarded-for': '203.0.113.1',
  'x-custom-test': 'synthetic-test-marker',
  referer: 'http://localhost/private',
}

async function listen(handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}

async function close(server) {
  if (server?.listening) {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
}

async function marker(name, respond) {
  const requests = []
  const server = await listen(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() })
    if (respond) return respond(req, res)
    res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'synthetic-upstream-cookie=1' })
    res.end(name)
  })
  return { requests, server, port: server.address().port }
}

async function send(port, path, method = 'GET', body = '', { host, localAddress, headers: input = fixtureHeaders } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...input }
    if (host) headers.host = host
    if (body) headers['content-length'] = Buffer.byteLength(body)
    const req = request({ hostname: '127.0.0.1', port, path, method, headers, localAddress, agent: false }, (res) => {
      res.setEncoding('utf8')
      let text = ''
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  })
}

function isolateProxyEnv(t) {
  const names = [
    'KEEPSAVE_API_PROXY', 'KEEPSAVE_RUST_PUBLIC_PROXY', 'KEEPSAVE_RUST_PUBLIC_PORT',
    'KEEPSAVE_RUST_SESSION_PROXY', 'KEEPSAVE_RUST_PROJECT_PROXY', 'KEEPSAVE_RUST_SECRET_PROXY',
    'KEEPSAVE_RUST_BATCH_PROXY', 'KEEPSAVE_RUST_HISTORICAL_PROXY',
    'KEEPSAVE_RUST_SECRET_WRITE_PROXY',
  ]
  const saved = names.map((name) => process.env[name])
  t.after(() => names.forEach((name, index) => {
    if (saved[index] === undefined) delete process.env[name]
    else process.env[name] = saved[index]
  }))
  for (const name of names) delete process.env[name]
}

function viteMiddleware() {
  return createVite({
    root: frontend,
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
  })
}

test('Vite selects the Rust public API and isolates it from credentialed routes', { timeout: 30_000 }, async (t) => {
  const go = await marker('go')
  t.after(() => close(go.server))
  const rust = await marker('rust')
  t.after(() => close(rust.server))
  isolateProxyEnv(t)
  process.env.KEEPSAVE_API_PROXY = 'http://127.0.0.1:' + go.port
  process.env.KEEPSAVE_RUST_PUBLIC_PORT = String(rust.port)

  const widget = '/api/v1/embed-config/11111111-1111-4111-a111-111111111111'
  for (const enabled of [false, true]) {
    if (enabled) process.env.KEEPSAVE_RUST_PUBLIC_PROXY = '1'
    else delete process.env.KEEPSAVE_RUST_PUBLIC_PROXY
    const vite = await viteMiddleware()
    let dev
    try {
      dev = await listen(vite.middlewares)
      const port = dev.address().port
      for (const endpoint of [widget, '/api/docs']) {
        const reply = await send(port, endpoint + '?synthetic=query')
        assert.equal(reply.status, 200)
        assert.equal(reply.text, enabled ? 'rust' : 'go')
        if (enabled) {
          const received = rust.requests.at(-1)
          assert.equal(received.path, endpoint)
          assert.equal(received.body, '')
          for (const key of Object.keys(fixtureHeaders)) assert.equal(received.headers[key], undefined)
          assert.equal(reply.headers['set-cookie'], undefined)
        }
      }
      if (!enabled) {
        assert.equal(rust.requests.length, 0)
        continue
      }
      for (const [method, path, body] of [
        ['POST', widget, 'synthetic request body'],
        ['HEAD', '/api/docs', ''],
        ['GET', widget, 'synthetic request body'],
        ['GET', '/api/v1/projects', ''],
        ['GET', '/api/v1/account/sessions', ''],
        ['DELETE', '/api/v1/account/sessions/11111111-1111-4111-a111-111111111111', ''],
        ['POST', '/api/v1/auth/logout', ''],
        ['GET', '/api/v1/projects/id/embed-config', ''],
        ['GET', widget + '/extra', ''],
        ['GET', '/api/docs-extra', ''],
      ]) {
        await send(port, path, method, body)
        const received = go.requests.at(-1)
        assert.equal(received.method, method)
        assert.equal(received.path, path)
        assert.equal(received.body, body)
        assert.equal(received.headers.authorization, fixtureHeaders.authorization)
      }
      // Vite permits *.localhost. The narrower Rust bridge still declines it.
      const otherHost = await send(port, widget, 'GET', '', { host: 'other.localhost' })
      assert.equal(otherHost.text, 'go')
      if (process.platform === 'linux') {
        // Linux routes 127/8 locally. Exercise the direct-peer check without a LAN listener.
        const otherPeer = await send(port, widget, 'GET', '', { localAddress: '127.0.0.2' })
        assert.equal(otherPeer.text, 'go')
      }
      assert.equal(rust.requests.length, 2)
      const goCount = go.requests.length
      await close(rust.server)
      const unavailable = await send(port, widget)
      assert.equal(unavailable.status, 502)
      assert.deepEqual(JSON.parse(unavailable.text), { error: 'Rust public API unavailable' })
      assert.equal(go.requests.length, goCount)
    } finally {
      await close(dev)
      await vite.close()
    }
  }
})

const sessions = '/api/v1/account/sessions'
const revoke = sessions + '/11111111-1111-4111-a111-111111111111'
const logout = '/api/v1/auth/logout'

test('the session switch selects only local session operations and never replays a write', { timeout: 30_000 }, async t => {
  isolateProxyEnv(t)
  const go = await marker('go')
  t.after(() => close(go.server))
  let fault
  const rust = await marker('rust', (req, res) => {
    if (fault === 'lost') return res.destroy()
    if (fault === 'redirect') return res.writeHead(307, { location: 'http://127.0.0.1:' + go.port + logout }).end()
    if (fault === 'queued') return res.writeHead(202).end('{}')
    res.setHeader('content-type', 'application/json')
    res.setHeader('set-cookie', 'do-not-forward=1')
    res.setHeader('cache-control', 'public')
    if (!req.headers.authorization) return res.writeHead(401).end('{"error":"authorization header required"}')
    if (fault === 'limited') return res.writeHead(429, { 'retry-after': '1' }).end('{"error":"rate limited"}')
    if (req.method === 'GET') return res.end('{"sessions":[]}')
    res.writeHead(204).end()
  })
  t.after(() => close(rust.server))
  process.env.KEEPSAVE_API_PROXY = 'http://127.0.0.1:' + go.port
  process.env.KEEPSAVE_RUST_SESSION_PROXY = '1'
  process.env.KEEPSAVE_RUST_PUBLIC_PORT = String(rust.port)

  for (const includePublic of [false, true]) {
    process.env.KEEPSAVE_RUST_PUBLIC_PROXY = includePublic ? '1' : '0'
    const vite = await viteMiddleware()
    let dev
    try {
      dev = await listen(vite.middlewares)
      const port = dev.address().port
      const origin = 'http://127.0.0.1:' + port
      const headers = { ...fixtureHeaders, origin }
      for (const [method, path] of [['GET', sessions], ['DELETE', revoke], ['POST', logout]]) {
        const result = await send(port, path + '?ignored=synthetic', method, '', { headers })
        assert.equal(result.status, method === 'GET' ? 200 : 204)
        assert.equal(result.text, method === 'GET' ? '{"sessions":[]}' : '')
        assert.equal(result.headers['cache-control'], 'no-store')
        assert.equal(result.headers['set-cookie'], undefined)
        const actual = rust.requests.at(-1)
        assert.equal(actual.method, method)
        assert.equal(actual.path, path)
        assert.equal(actual.body, '')
        assert.equal(actual.headers.authorization, fixtureHeaders.authorization)
        for (const key of Object.keys(headers)) {
          if (key !== 'authorization') assert.equal(actual.headers[key], undefined)
        }
      }
      const denied = await send(port, sessions, 'GET', '', { headers: { cookie: fixtureHeaders.cookie } })
      assert.equal(denied.status, 401)
      assert.equal(denied.headers['content-type'], 'application/json')
      assert.equal(rust.requests.at(-1).headers.cookie, undefined)
      const docs = await send(port, '/api/docs')
      if (includePublic) {
        assert.equal(docs.status, 401) // The marker refuses requests without a Bearer.
        assert.equal(rust.requests.at(-1).headers.authorization, undefined)
      } else {
        assert.equal(docs.text, 'go')
      }
      for (const path of ['/api/v1/projects', '/api/v1/account/connections', '/api/v1/account/sessions-extra']) {
        assert.equal((await send(port, path)).text, 'go')
        assert.equal(go.requests.at(-1).headers.authorization, fixtureHeaders.authorization)
      }

      const before = [go.requests.length, rust.requests.length]
      assert.equal((await send(port, logout, 'POST', 'unexpected')).status, 400)
      assert.equal((await send(port, revoke, 'DELETE', '', {
        headers: { ...headers, 'transfer-encoding': 'chunked' },
      })).status, 400)
      assert.equal((await send(port, sessions + '/invalid-id', 'DELETE')).status, 404)
      assert.equal((await send(port, revoke.replace('sessions', 's%65ssions'), 'DELETE')).status, 404)
      assert.equal((await send(port, '/api/v1/auth/%6Cogout', 'POST')).status, 404)
      assert.equal((await send(port, '/api/v1/auth%2Flogout', 'POST')).status, 404)
      assert.equal((await send(port, revoke + '/extra', 'DELETE')).status, 404)
      assert.equal((await send(port, logout, 'GET')).status, 404)
      assert.equal((await send(port, sessions, 'POST')).status, 404)
      assert.equal((await send(port, sessions, 'GET', '', { host: 'other.localhost' })).status, 403)
      assert.equal((await send(port, logout, 'POST', '', {
        headers: { ...headers, origin: 'https://other.example' },
      })).status, 403)
      if (process.platform === 'linux') {
        assert.equal((await send(port, sessions, 'GET', '', { localAddress: '127.0.0.2' })).status, 403)
      }
      assert.deepEqual([go.requests.length, rust.requests.length], before)

      fault = 'limited'
      const limited = await send(port, sessions)
      assert.equal(limited.status, 429)
      assert.equal(limited.headers['retry-after'], '1')
      for (const kind of ['lost', 'redirect', 'queued']) {
        fault = kind
        const seen = rust.requests.length
        const failed = await send(port, revoke, 'DELETE')
        assert.equal(failed.status, 502)
        assert.equal(failed.headers.location, undefined)
        assert.equal(failed.headers['cache-control'], 'no-store')
        assert.equal(rust.requests.length, seen + 1)
        assert.equal(go.requests.length, before[0])
      }
      fault = undefined
      if (includePublic) {
        await close(rust.server)
        assert.equal((await send(port, logout, 'POST')).status, 502)
        assert.equal(go.requests.length, before[0])
      }
    } finally {
      await close(dev)
      await vite.close()
    }
  }
})

test('project switch selects only local project detail and revision metadata', { timeout: 30_000 }, async t => {
  isolateProxyEnv(t)
  const project = '/api/v1/projects/11111111-1111-4111-a111-111111111111'
  const secret = project + '/secrets/22222222-2222-4222-a222-222222222222'
  const history = secret + '/versions'
  const go = await marker('go')
  t.after(() => close(go.server))
  let redirect = false
  const rust = await marker('rust', (req, res) => {
    if (redirect) return res.writeHead(307, { location: 'http://127.0.0.1:' + go.port + project }).end()
    res.setHeader('cache-control', 'public')
    res.setHeader('set-cookie', 'do-not-forward=1')
    if (req.headers['x-api-key'] === 'denied') return res.writeHead(403).end('denied')
    if (req.url !== '/api/docs' && !req.headers.authorization && !req.headers['x-api-key']) {
      return res.writeHead(401).end('missing')
    }
    res.end('rust')
  })
  t.after(() => close(rust.server))
  process.env.KEEPSAVE_API_PROXY = 'http://127.0.0.1:' + go.port
  process.env.KEEPSAVE_RUST_PUBLIC_PORT = String(rust.port)

  // Exercise both independent and combined opt-in, including a session-only migration.
  for (const [enabled, others] of [[false, false], [false, true], [true, false], [true, true]]) {
    if (enabled) process.env.KEEPSAVE_RUST_PROJECT_PROXY = '1'
    process.env.KEEPSAVE_RUST_SESSION_PROXY = others ? '1' : '0'
    process.env.KEEPSAVE_RUST_PUBLIC_PROXY = others ? '1' : '0'
    const vite = await viteMiddleware()
    let dev
    try {
      dev = await listen(vite.middlewares)
      const port = dev.address().port
      for (const path of [sessions, '/api/docs']) {
        assert.equal((await send(port, path)).text, others ? 'rust' : 'go')
      }
      if (!enabled) {
        for (const path of [project, history]) {
          assert.equal((await send(port, path)).text, 'go')
          assert.equal(go.requests.at(-1).headers['x-api-key'], fixtureHeaders['x-api-key'])
        }
        continue
      }
      for (const [method, path] of [
        ['GET', '/api/v1/projects'], ['HEAD', project], ['PUT', project], ['DELETE', project],
        ['GET', project + '/embed-config'], ['GET', project + '/secrets'], ['POST', project + '/secrets'],
        ['GET', secret], ['PUT', secret], ['GET', history + '/1'], ['POST', history + '/1/restore'],
      ]) {
        await send(port, path, method)
        assert.equal(go.requests.at(-1).method, method)
        assert.equal(go.requests.at(-1).path, path)
        assert.equal(go.requests.at(-1).headers.authorization, fixtureHeaders.authorization)
      }
      const goCount = go.requests.length
      const headers = { ...fixtureHeaders, origin: 'http://127.0.0.1:' + port }
      const bearer = { ...headers, 'x-api-key': '' }
      for (const [path, query, input, expectedPath, credential, status] of [
        [project, '?environment=prod&token=drop', headers, project, 'authorization', 200],
        [project, '', { 'x-api-key': 'ignored' }, project, undefined, 401],
        [history, '?token=drop&%65nvironment=UAT&environment=prod', headers, history + '?environment=UAT', 'x-api-key', 200],
        [history, '?environment=&environment=prod', bearer, history, 'authorization', 200],
        [history, '?environment=alpha', { authorization: headers.authorization }, history + '?environment=alpha', 'authorization', 200],
        [history, '', { ...headers, 'x-api-key': 'denied' }, history, 'x-api-key', 403],
      ]) {
        const result = await send(port, path + query, 'GET', '', { headers: input })
        assert.equal(result.status, status)
        assert.equal(result.headers['cache-control'], 'no-store')
        assert.equal(result.headers['set-cookie'], undefined)
        const actual = rust.requests.at(-1)
        assert.equal(actual.method, 'GET')
        assert.equal(actual.path, expectedPath)
        assert.equal(actual.body, '')
        for (const key of Object.keys(headers)) {
          assert.equal(actual.headers[key], key === credential ? input[key] : undefined)
        }
      }
      const rustCount = rust.requests.length
      for (const path of [
        project + '/', history + '/', project.replace('projects', 'pro%6Aects'),
        project.replace('1111', '%31111'), history.replace('/secrets/', '%2Fsecrets/'),
        history.replace('versions', 'v%65rsions'), '/api/v1/projects/invalid', project + '/secrets/invalid/versions',
      ]) {
        assert.equal((await send(port, path)).status, 404)
      }
      assert.equal((await send(port, history + '?environment=alpha%26token%3Ddrop')).status, 400)
      assert.equal((await send(port, history, 'GET', 'unexpected')).status, 400)
      assert.equal((await send(port, project, 'GET', '', { host: 'other.localhost' })).status, 403)
      assert.equal((await send(port, history, 'GET', '', { headers: { origin: 'https://other.example' } })).status, 403)
      assert.equal((await send(port, project, 'GET', '', { headers: { authorization: 'Basic synthetic' } })).status, 401)
      for (const key of ['authorization', 'x-api-key']) {
        const duplicate = { ...headers, [key]: [headers[key], headers[key]] }
        assert.equal((await send(port, history, 'GET', '', { headers: duplicate })).status, 400)
      }
      if (process.platform === 'linux') {
        assert.equal((await send(port, history, 'GET', '', { localAddress: '127.0.0.2' })).status, 403)
      }
      assert.equal(rust.requests.length, rustCount)
      redirect = true
      const failed = await send(port, history)
      assert.equal(failed.status, 502)
      assert.equal(failed.headers.location, undefined)
      assert.equal(rust.requests.length, rustCount + 1)
      redirect = false
      if (others) {
        await close(rust.server)
        assert.equal((await send(port, project)).status, 502)
      }
      assert.equal(go.requests.length, goCount)
    } finally {
      await close(dev)
      await vite.close()
    }
  }
})

test('current secret reads use their own switch, filter inputs and never replay', { timeout: 30_000 }, async t => {
  isolateProxyEnv(t)
  const project = '/api/v1/projects/11111111-1111-4111-a111-111111111111'
  const list = project + '/secrets'
  const item = list + '/22222222-2222-4222-a222-222222222222'
  const history = item + '/versions'
  const go = await marker('go')
  t.after(() => close(go.server))
  let fault
  const rust = await marker('rust', (req, res) => {
    if (fault === 'lost') return res.destroy()
    if (fault === 'redirect') return res.writeHead(307, { location: 'http://127.0.0.1:' + go.port + item }).end()
    res.setHeader('cache-control', 'public')
    res.setHeader('set-cookie', 'do-not-forward=1')
    if (req.headers['x-api-key'] === 'denied') return res.writeHead(403).end('denied')
    if (req.url !== '/api/docs' && !req.headers.authorization && !req.headers['x-api-key']) {
      return res.writeHead(401).end('missing')
    }
    res.end('rust')
  })
  t.after(() => close(rust.server))
  process.env.KEEPSAVE_API_PROXY = 'http://127.0.0.1:' + go.port
  process.env.KEEPSAVE_RUST_PUBLIC_PORT = String(rust.port)

  for (const others of [false, true]) {
    process.env.KEEPSAVE_RUST_SECRET_PROXY = '1'
    process.env.KEEPSAVE_RUST_PROJECT_PROXY = others ? '1' : '0'
    process.env.KEEPSAVE_RUST_SESSION_PROXY = others ? '1' : '0'
    process.env.KEEPSAVE_RUST_PUBLIC_PROXY = others ? '1' : '0'
    const vite = await viteMiddleware()
    let dev
    try {
      dev = await listen(vite.middlewares)
      const port = dev.address().port
      for (const path of [project, history, sessions, '/api/docs']) {
        assert.equal((await send(port, path)).text, others ? 'rust' : 'go')
      }
      for (const [method, path] of [
        ['GET', '/api/v1/projects'], ['HEAD', list], ['HEAD', item], ['POST', list],
        ['POST', list + '/batch'], ['PUT', item], ['DELETE', item],
        ['GET', history + '/1'], ['POST', history + '/1/restore'],
      ]) {
        await send(port, path, method)
        assert.equal(go.requests.at(-1).method, method)
        assert.equal(go.requests.at(-1).path, path)
      }

      const goCount = go.requests.length
      const headers = { ...fixtureHeaders, origin: 'http://127.0.0.1:' + port, 'sec-fetch-site': 'same-origin' }
      const bearer = { ...headers, 'x-api-key': '' }
      for (const [path, query, input, suffix, credential, status] of [
        [list, '?drop=token&%65nvironment=UAT&environment=prod&resolve=true&resolve=false', headers, '?environment=UAT&resolve=true', 'x-api-key', 200],
        [list, '?environment=alpha&resolve=false&resolve=true', bearer, '?environment=alpha', 'authorization', 200],
        [list, '?environment=&environment=prod&resolve=TRUE', bearer, '', 'authorization', 200],
        [list, '?resolve=true&extra=ignored', headers, '?resolve=true', 'x-api-key', 200],
        [item, '?resolve=true&token=drop', headers, '', 'x-api-key', 200],
        [item, '?resolve=true&environment=prod', { authorization: headers.authorization }, '?environment=prod', 'authorization', 200],
        [item, '', { ...headers, 'x-api-key': 'denied' }, '', 'x-api-key', 403],
        [item, '', { cookie: headers.cookie }, '', undefined, 401],
      ]) {
        const result = await send(port, path + query, 'GET', '', { headers: input })
        assert.equal(result.status, status)
        assert.equal(result.headers['cache-control'], 'no-store')
        assert.equal(result.headers['set-cookie'], undefined)
        const actual = rust.requests.at(-1)
        assert.equal(actual.method, 'GET')
        assert.equal(actual.path, path + suffix)
        assert.equal(actual.body, '')
        for (const key of Object.keys(headers)) {
          assert.equal(actual.headers[key], key === credential ? input[key] : undefined)
        }
      }

      const rustCount = rust.requests.length
      for (const path of [
        list + '/', item + '/', list + '/batch', list + '/invalid', '/api/v1/projects/bad/secrets',
        list.replace('secrets', 'secr%65ts'), item.replace('2222', '%32222'),
        item.replace('/secrets/', '/secrets%2F'), item.replace('/secrets/', '/secrets//'),
      ]) {
        assert.equal((await send(port, path)).status, 404)
      }
      assert.equal((await send(port, list + '?environment=uat%26token%3Dleak')).status, 400)
      assert.equal((await send(port, list, 'GET', 'unexpected')).status, 400)
      assert.equal((await send(port, item, 'GET', '', { headers: { 'transfer-encoding': 'chunked' } })).status, 400)
      assert.equal((await send(port, item, 'GET', '', { host: 'other.localhost' })).status, 403)
      assert.equal((await send(port, list, 'GET', '', { headers: { origin: 'https://other.example' } })).status, 403)
      assert.equal((await send(port, item, 'GET', '', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
      assert.equal((await send(port, list, 'GET', '', { headers: { authorization: 'Basic synthetic' } })).status, 401)
      for (const key of ['authorization', 'x-api-key']) {
        const duplicate = { ...headers, [key]: [headers[key], headers[key]] }
        assert.equal((await send(port, list, 'GET', '', { headers: duplicate })).status, 400)
      }
      if (process.platform === 'linux') {
        assert.equal((await send(port, item, 'GET', '', { localAddress: '127.0.0.2' })).status, 403)
      }
      assert.equal(rust.requests.length, rustCount)
      for (const mode of ['lost', 'redirect']) {
        fault = mode
        const before = rust.requests.length
        const result = await send(port, item)
        assert.equal(result.status, 502)
        assert.equal(result.headers.location, undefined)
        assert.equal(result.headers['cache-control'], 'no-store')
        assert.equal(rust.requests.length, before + 1)
      }
      fault = undefined
      if (others) {
        await close(rust.server)
        assert.equal((await send(port, list + '?environment=alpha')).status, 502)
      }
      assert.equal(go.requests.length, goCount)
    } finally {
      await close(dev)
      await vite.close()
    }
  }
})

test('batch, historical reads and secret writes are independently gated, bounded and never replayed', { timeout: 30_000 }, async t => {
  isolateProxyEnv(t)
  const project = '/api/v1/projects/11111111-1111-4111-a111-111111111111'
  const list = project + '/secrets'
  const item = list + '/22222222-2222-4222-a222-222222222222'
  const history = item + '/versions'
  const version = history + '/17'
  const batch = list + '/batch'
  const create = JSON.stringify({ key: 'SAMPLE', value: 'synthetic-หนึ่ง', environment: 'alpha' })
  const update = JSON.stringify({ value: 'synthetic-สอง', expected_revision: 12 })
  const body = ' { "environment": "alpha", "keys": ["THREE","หนึ่ง","THREE"] }\n'
  const go = await marker('go')
  t.after(() => close(go.server))
  let fault
  const rust = await marker('rust', (req, res) => {
    if (fault === 'lost') return res.destroy()
    if (fault === 'redirect') return res.writeHead(307, { location: 'http://127.0.0.1:' + go.port + batch }).end()
    if (fault === 'empty') return res.writeHead(204).end()
    const creating = req.method === 'POST' && req.url.split('?')[0] === list
    if (fault === 'unexpected') return res.writeHead(creating ? 200 : 201).end()
    if (fault === 'stale') return res.writeHead(409).end('conflict')
    res.setHeader('cache-control', 'public')
    res.setHeader('set-cookie', 'do-not-forward=1')
    if (req.headers['x-api-key'] === 'denied') return res.writeHead(403).end('denied')
    if (!req.headers.authorization && !req.headers['x-api-key']) return res.writeHead(401).end('missing')
    if (creating) res.statusCode = 201
    res.end('rust')
  })
  t.after(() => close(rust.server))
  process.env.KEEPSAVE_API_PROXY = 'http://127.0.0.1:' + go.port
  process.env.KEEPSAVE_RUST_PUBLIC_PORT = String(rust.port)

  for (const [batches, versions, writes] of [
    [false, false, false], [true, false, false], [false, true, false],
    [false, false, true], [true, true, false], [true, true, true],
  ]) {
    const combined = batches && versions
    process.env.KEEPSAVE_RUST_BATCH_PROXY = batches ? '1' : '0'
    process.env.KEEPSAVE_RUST_HISTORICAL_PROXY = versions ? '1' : '0'
    process.env.KEEPSAVE_RUST_SECRET_WRITE_PROXY = writes ? '1' : '0'
    process.env.KEEPSAVE_RUST_PROJECT_PROXY = combined ? '1' : '0'
    process.env.KEEPSAVE_RUST_SECRET_PROXY = combined ? '1' : '0'
    const vite = await viteMiddleware()
    let dev
    try {
      dev = await listen(vite.middlewares)
      const port = dev.address().port
      for (const path of [project, list, item, history]) {
        assert.equal((await send(port, path)).text, combined ? 'rust' : 'go')
      }
      for (const [method, path] of [
        ['PUT', list], ['POST', item], ['DELETE', item], ['POST', version + '/restore'],
        ['POST', version], ['HEAD', version], ['GET', project + '/env-export'],
      ]) {
        await send(port, path, method)
        assert.equal(go.requests.at(-1).path, path)
        assert.equal(go.requests.at(-1).method, method)
      }
      const headers = { ...fixtureHeaders, origin: 'http://127.0.0.1:' + port, 'content-type': 'application/json; charset=UTF-8' }
      for (const [enabled, method, path, payload, success] of [
        [batches, 'POST', batch, body, 200], [versions, 'GET', version, '', 200],
        [writes, 'POST', list, create, 201], [writes, 'PUT', item, update, 200],
      ]) {
        if (!enabled) {
          assert.equal((await send(port, path, method, payload, { headers })).text, 'go')
          assert.ok(go.requests.at(-1).body === payload)
          continue
        }
        const goCount = go.requests.length
        for (const [input, credential, status] of [
          [headers, 'x-api-key', success],
          [{ ...headers, 'x-api-key': '' }, 'authorization', success],
          [{ ...headers, 'x-api-key': 'denied' }, 'x-api-key', 403],
          [{ 'content-type': 'application/json', cookie: headers.cookie }, undefined, 401],
        ]) {
          const result = await send(port, path + '?token=drop&environment=UAT&environment=prod&resolve=true&expected_revision=7',
            method, payload, { headers: input })
          assert.equal(result.status, status)
          assert.equal(result.headers['cache-control'], 'no-store')
          assert.equal(result.headers['set-cookie'], undefined)
          const actual = rust.requests.at(-1)
          assert.equal(actual.path, path + '?environment=UAT')
          assert.equal(actual.method, method)
          assert.ok(actual.body === payload)
          assert.equal(actual.headers['content-type'], payload ? 'application/json' : undefined)
          assert.equal(actual.headers['content-length'], payload ? String(Buffer.byteLength(payload)) : undefined)
          for (const key of [...Object.keys(fixtureHeaders), 'origin']) {
            assert.equal(actual.headers[key], key === credential ? input[key] : undefined)
          }
        }

        const before = rust.requests.length
        for (const invalid of [
          path + '/', path.replace('secrets', 's%65crets'), path.replace('/secrets', '//secrets'),
          path.replace('/secrets', '%2Fsecrets'), path.replace('11111111', 'bad'),
        ]) {
          assert.equal((await send(port, invalid, method, payload, { headers })).status, 404)
        }
        for (const [change, status] of [
          [{ origin: 'https://other.example' }, 403], [{ host: 'other.localhost' }, 403],
          [{ 'sec-fetch-site': 'cross-site' }, 403], [{ 'x-api-key': ['a', 'b'] }, 400],
          [{ authorization: ['Bearer one', 'Bearer two'] }, 400],
          [{ authorization: 'Basic synthetic', 'x-api-key': '' }, 401],
        ]) {
          assert.equal((await send(port, path, method, payload, { headers: { ...headers, ...change } })).status, status)
        }
        assert.equal((await send(port, path + '?environment=uat%26leak', method, payload, { headers })).status, 400)
        if (method === 'PUT') {
          for (const alias of [list + '/bad', list + '/batch', item.replace('22222222', '%32222222')]) {
            assert.equal((await send(port, alias, method, payload, { headers })).status, 404)
          }
        }
        if (method === 'GET') {
          assert.equal((await send(port, version, 'GET', body, { headers })).status, 400)
          for (const revision of ['0', '01', '+1', '-1', '1.5', '9223372036854775808', '%31']) {
            assert.equal((await send(port, history + '/' + revision)).status, 404)
          }
          assert.equal((await send(port, version.replace('22222222', 'bad'))).status, 404)
          assert.equal(rust.requests.length, before)
          assert.equal((await send(port, history + '/9223372036854775807')).status, 200)
        } else {
          assert.equal((await send(port, path, method, '', { headers })).status, 400)
          for (const [change, data, status] of [
            [{ 'transfer-encoding': 'chunked' }, '', 400], [{ 'content-type': 'text/plain' }, payload, 415],
            [{ 'content-encoding': 'gzip' }, payload, 415], [{ 'content-length': String((1 << 20) + 1) }, '', 413],
          ]) {
            assert.equal((await send(port, path, method, data, { headers: { ...headers, ...change } })).status, status)
          }
          assert.equal(rust.requests.length, before)
          const limit = payload + ' '.repeat((1 << 20) - Buffer.byteLength(payload))
          assert.equal((await send(port, path, method, limit, { headers })).status, success)
          assert.ok(rust.requests.at(-1).body === limit)
        }
        if (method === 'PUT') {
          const legacy = JSON.stringify({ value: 'synthetic-no-revision' })
          assert.equal((await send(port, path, method, legacy, { headers })).status, 200)
          assert.ok(rust.requests.at(-1).body === legacy)
          fault = 'stale'
          const count = rust.requests.length
          const conflict = await send(port, path, method, payload, { headers })
          assert.equal(conflict.status, 409)
          assert.equal(conflict.text, 'conflict')
          assert.equal(conflict.headers['cache-control'], 'no-store')
          assert.equal(rust.requests.length, count + 1)
        }
        for (const mode of ['lost', 'redirect', 'empty', 'unexpected']) {
          fault = mode
          const count = rust.requests.length
          const result = await send(port, path, method, payload, { headers })
          assert.equal(result.status, 502)
          assert.equal(result.headers.location, undefined)
          assert.equal(result.headers['cache-control'], 'no-store')
          assert.equal(rust.requests.length, count + 1)
        }
        fault = undefined
        assert.equal(go.requests.length, goCount)
      }
      if (combined && writes) {
        await close(rust.server)
        const count = go.requests.length
        assert.equal((await send(port, batch, 'POST', body, { headers })).status, 502)
        assert.equal((await send(port, list, 'POST', create, { headers })).status, 502)
        assert.equal((await send(port, item, 'PUT', update, { headers })).status, 502)
        assert.equal((await send(port, version)).status, 502)
        assert.equal(go.requests.length, count)
      }
    } finally {
      await close(dev)
      await vite.close()
    }
  }
})

test('invalid Rust proxy selection or port fails setup', { timeout: 15_000 }, async t => {
  isolateProxyEnv(t)
  for (const name of ['KEEPSAVE_RUST_BATCH_PROXY', 'KEEPSAVE_RUST_HISTORICAL_PROXY', 'KEEPSAVE_RUST_SECRET_WRITE_PROXY']) {
    process.env[name] = 'yes'
    await assert.rejects(viteMiddleware(), new RegExp(name + ' must be 0 or 1'))
    delete process.env[name]
  }
  process.env.KEEPSAVE_RUST_SECRET_PROXY = 'true'
  await assert.rejects(viteMiddleware(), /KEEPSAVE_RUST_SECRET_PROXY must be 0 or 1/)
  delete process.env.KEEPSAVE_RUST_SECRET_PROXY
  process.env.KEEPSAVE_RUST_PROJECT_PROXY = 'true'
  await assert.rejects(viteMiddleware(), /KEEPSAVE_RUST_PROJECT_PROXY must be 0 or 1/)
  delete process.env.KEEPSAVE_RUST_PROJECT_PROXY
  process.env.KEEPSAVE_RUST_SESSION_PROXY = 'true'
  await assert.rejects(viteMiddleware(), /KEEPSAVE_RUST_SESSION_PROXY must be 0 or 1/)
  process.env.KEEPSAVE_RUST_SESSION_PROXY = '1'
  process.env.KEEPSAVE_RUST_PUBLIC_PORT = '65536'
  await assert.rejects(viteMiddleware(), /KEEPSAVE_RUST_PUBLIC_PORT must be a port/)
})
