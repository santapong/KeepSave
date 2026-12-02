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

async function marker(name) {
  const requests = []
  const server = await listen(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() })
    res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'synthetic-upstream-cookie=1' })
    res.end(name)
  })
  return { requests, server, port: server.address().port }
}

async function send(port, path, method = 'GET', body = '', { host, localAddress } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...fixtureHeaders }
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

test('Vite selects the Rust public API and isolates it from credentialed routes', { timeout: 30_000 }, async (t) => {
  const go = await marker('go')
  t.after(() => close(go.server))
  const rust = await marker('rust')
  t.after(() => close(rust.server))
  const names = ['KEEPSAVE_API_PROXY', 'KEEPSAVE_RUST_PUBLIC_PROXY', 'KEEPSAVE_RUST_PUBLIC_PORT']
  const saved = names.map((name) => process.env[name])
  t.after(() => names.forEach((name, index) => {
    if (saved[index] === undefined) delete process.env[name]
    else process.env[name] = saved[index]
  }))
  process.env.KEEPSAVE_API_PROXY = 'http://127.0.0.1:' + go.port
  process.env.KEEPSAVE_RUST_PUBLIC_PORT = String(rust.port)

  const widget = '/api/v1/embed-config/11111111-1111-4111-a111-111111111111'
  for (const enabled of [false, true]) {
    if (enabled) process.env.KEEPSAVE_RUST_PUBLIC_PROXY = '1'
    else delete process.env.KEEPSAVE_RUST_PUBLIC_PROXY
    const vite = await createVite({
      root: frontend,
      logLevel: 'error',
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { middlewareMode: true, hmr: false, watch: null },
    })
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
