import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'
import { request } from 'node:http'

const sessionsPath = '/api/v1/account/sessions'
const logoutPath = '/api/v1/auth/logout'
const revokePath = /^\/api\/v1\/account\/sessions\/[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i
const projectMetadata = /^\/api\/v1\/projects\/([^/]+)(?:\/secrets\/([^/]+)\/versions)?\/?$/
const currentSecrets = /^\/api\/v1\/projects\/([^/]+)\/secrets(?:\/([^/]+))?\/?$/
const batchSecrets = /^\/api\/v1\/projects\/([^/]+)\/secrets\/batch\/?$/
const historicalSecret = /^\/api\/v1\/projects\/([^/]+)\/secrets\/([^/]+)\/versions\/([^/]+)\/?$/
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i
const maxBatchBytes = 1 << 20

function canonicalRevision(value: string) {
  return /^[1-9]\d{0,18}$/.test(value) && (value.length < 19 || value <= '9223372036854775807')
}

function rustProxyEnabled(name: string) {
  const value = process.env[name]
  if (value === undefined || value === '0') return false
  if (value === '1') return true
  throw new Error(name + ' must be 0 or 1')
}

// Each operation that can return secret values has an independent development opt-in.
function rustDevProxy(): Plugin {
  let publicEnabled = false
  let sessionsEnabled = false
  let projectsEnabled = false
  let secretsEnabled = false
  let batchEnabled = false
  let historicalEnabled = false
  const enabled = () => publicEnabled || sessionsEnabled || projectsEnabled || secretsEnabled || batchEnabled || historicalEnabled
  let port = '18080'
  return {
    name: 'keepsave-rust-dev-proxy',
    apply: 'serve',
    // Validate before Vite allocates its HTTP server and watchers.
    config() {
      publicEnabled = rustProxyEnabled('KEEPSAVE_RUST_PUBLIC_PROXY')
      sessionsEnabled = rustProxyEnabled('KEEPSAVE_RUST_SESSION_PROXY')
      projectsEnabled = rustProxyEnabled('KEEPSAVE_RUST_PROJECT_PROXY')
      secretsEnabled = rustProxyEnabled('KEEPSAVE_RUST_SECRET_PROXY')
      batchEnabled = rustProxyEnabled('KEEPSAVE_RUST_BATCH_PROXY')
      historicalEnabled = rustProxyEnabled('KEEPSAVE_RUST_HISTORICAL_PROXY')
      if (!enabled()) return
      port = process.env.KEEPSAVE_RUST_PUBLIC_PORT ?? '18080'
      if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
        throw new Error('KEEPSAVE_RUST_PUBLIC_PORT must be a port between 1 and 65535')
      }
    },
    configureServer(server) {
      if (!enabled()) return
      const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
      const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? ''
        const pathname = url.split('?', 1)[0]
        // Classify the same decoded path the Go router would see. Only the
        // canonical, unencoded spelling can be sent to a protected Rust route.
        let decoded = pathname
        const projectGet = projectsEnabled && req.method === 'GET'
        const secretGet = secretsEnabled && req.method === 'GET'
        const batchPost = batchEnabled && req.method === 'POST'
        const historicalGet = historicalEnabled && req.method === 'GET'
        if ((sessionsEnabled || projectGet || secretGet || batchPost || historicalGet) && pathname.includes('%')) {
          try { decoded = decodeURIComponent(pathname) }
          catch { return reject(400, 'Invalid request path') }
        }
        const sessionRoute = sessionsEnabled && [sessionsPath, logoutPath].some(
          path => decoded === path || decoded.startsWith(path + '/'),
        )
        // Recognize slash aliases to reject them here, before Go can receive
        // a malformed value request or redirect it to a different path.
        const normalized = decoded.replace(/\/{2,}/g, '/')
        const match = (pattern: RegExp) => pattern.exec(normalized) ?? pattern.exec(pathname)
        const secretRoute = secretGet ? match(currentSecrets) : null
        const batchRoute = batchPost ? match(batchSecrets) : null
        const historicalRoute = historicalGet ? match(historicalSecret) : null
        const valueRoute = secretRoute ?? batchRoute ?? historicalRoute
        const projectRoute = valueRoute ?? (projectGet ? match(projectMetadata) : null)
        const protectedRoute = sessionRoute || !!projectRoute
        const publicRoute = publicEnabled && req.method === 'GET'
          && (pathname === '/api/docs' || /^\/api\/v1\/embed-config\/[^/\\#?]+$/.test(pathname))
        if (!protectedRoute && !publicRoute) return next()

        function reject(status: number, message: string) {
          if (res.destroyed || res.headersSent) return res.destroy()
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ error: message }))
        }

        // This middleware runs ahead of Vite's own host checks. A malformed
        // protected operation must never fall through to a different backend.
        const host = req.headers.host ?? ''
        const local = loopback.has(req.socket.remoteAddress ?? '') && localHost.test(host)
        const hasBody = !!req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0
        const headers: Record<string, string> = {}
        let upstreamPath = pathname
        if (protectedRoute) {
          const route = sessionRoute ? 'Session route unavailable' : 'Project route unavailable'
          if (decoded !== pathname || (projectRoute && normalized !== pathname)) return reject(404, route)
          const scheme = 'encrypted' in req.socket && req.socket.encrypted ? 'https://' : 'http://'
          const origin = req.headers.origin
          const site = req.headers['sec-fetch-site']
          const sameSite = site === undefined || site === 'same-origin' || site === 'none'
          if (!local || (origin !== undefined && origin !== scheme + host)
            || (valueRoute && (req.headersDistinct.host?.length !== 1 || !sameSite))) {
            return reject(403, sessionRoute ? 'Local session request required' : 'Local project request required')
          }
          if (sessionRoute) {
            const allowed = (req.method === 'GET' && pathname === sessionsPath)
              || (req.method === 'POST' && pathname === logoutPath)
              || (req.method === 'DELETE' && revokePath.test(pathname))
            if (!allowed) return reject(404, route)
          }
          if ((!batchRoute && hasBody) || (req.headersDistinct.authorization?.length ?? 0) > 1) {
            return reject(400, sessionRoute ? 'Invalid session request' : 'Invalid project request')
          }
          if (projectRoute) {
            const [, project, secret] = projectRoute
            if (!uuid.test(project) || (secret && !uuid.test(secret)) || pathname.endsWith('/')) {
              return reject(404, route)
            }
            if (historicalRoute && !canonicalRevision(historicalRoute[3])) return reject(404, route)
            if (batchRoute) {
              // Only relay a bounded, unencoded JSON body. HTTP framing limits
              // the stream to the declared length. Keep JSON bytes in wire order.
              const length = Number(req.headers['content-length'] ?? 0)
              if (req.headers['transfer-encoding'] || req.headersDistinct['content-length']?.length !== 1
                || !Number.isSafeInteger(length) || length <= 0) {
                return reject(400, 'Invalid batch length')
              }
              if (length > maxBatchBytes) return reject(413, 'Batch request too large')
              if (req.headers['content-encoding'] !== undefined || req.headersDistinct['content-type']?.length !== 1
                || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(req.headers['content-type'] ?? '')) {
                return reject(415, 'JSON batch required')
              }
              headers['Content-Type'] = 'application/json'
              headers['Content-Length'] = String(length)
            }
            if (secret || valueRoute) {
              const keys = req.headersDistinct['x-api-key'] ?? []
              if (keys.length > 1) return reject(400, 'Invalid project request')
              if (keys[0]) headers['X-API-Key'] = keys[0]
              const query = new URLSearchParams(url.slice(pathname.length))
              const environment = query.get('environment')
              if (environment) {
                if (!/^(alpha|uat|prod)$/i.test(environment)) return reject(400, 'Invalid environment')
                upstreamPath += '?environment=' + environment
              }
              if (secretRoute && !secret && query.get('resolve') === 'true') {
                upstreamPath += (environment ? '&' : '?') + 'resolve=true'
              }
            }
          }
          // Go ignores API keys on project detail and gives a nonempty key
          // priority over Bearer on secret reads. Send only that credential.
          if (!headers['X-API-Key'] && req.headers.authorization) {
            if (projectRoute && !req.headers.authorization.startsWith('Bearer ')) {
              return reject(401, 'invalid authorization format')
            }
            headers.Authorization = req.headers.authorization
          }
        } else if (!local || hasBody) {
          return next()
        }

        if (Number(port) === req.socket.localPort) return reject(502, 'Rust proxy port conflict')
        // Reconstruct one request from the allowlisted fields.
        // A value read records an audit event. Never replay a request or follow a redirect.
        const unavailable = () => reject(502, sessionRoute ? 'Rust session API unavailable'
          : projectRoute ? 'Rust project API unavailable' : 'Rust public API unavailable')
        const upstream = request({
          hostname: '127.0.0.1', port, path: upstreamPath, method: req.method, headers,
          signal: AbortSignal.timeout(5000),
        }, (reply) => {
          const status = reply.statusCode ?? 502
          if (protectedRoute && status >= 200 && status < 400
            && status !== (req.method === 'GET' || batchRoute ? 200 : 204)) {
            reply.resume()
            return unavailable()
          }
          res.statusCode = status
          for (const name of ['content-type', 'cache-control', 'retry-after',
            'x-content-type-options', 'x-frame-options', 'content-security-policy',
            'referrer-policy', 'permissions-policy', 'x-xss-protection', 'strict-transport-security']) {
            const value = reply.headers[name]
            if (value !== undefined) res.setHeader(name, value)
          }
          if (protectedRoute) res.setHeader('Cache-Control', 'no-store')
          reply.on('error', () => res.destroy())
          reply.pipe(res)
        })
        res.on('close', () => upstream.destroy())
        upstream.on('error', unavailable)
        if (batchRoute) {
          req.on('error', () => upstream.destroy())
          req.pipe(upstream)
        } else {
          upstream.end()
        }
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), rustDevProxy()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    rollupOptions: {
      output: {
        // Keep React in its own long-cache vendor chunk; route chunks are
        // split via React.lazy in App.tsx (recharts ends up in the admin
        // dashboard chunk, loaded only when that route is visited).
        manualChunks: {
          'react-vendor': ['react', 'react-dom', 'react-router-dom'],
        },
      },
    },
  },
  server: {
    port: 3000,
    proxy: {
      '/api': {
        target: process.env.KEEPSAVE_API_PROXY || 'http://localhost:8080',
        changeOrigin: true,
      },
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: './src/test-setup.ts',
  },
})
