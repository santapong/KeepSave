import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'
import { request } from 'node:http'

const sessionsPath = '/api/v1/account/sessions'
const logoutPath = '/api/v1/auth/logout'
const revokePath = /^\/api\/v1\/account\/sessions\/[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i
const projectMetadata = /^\/api\/v1\/projects\/([^/]+)(?:\/secrets\/([^/]+)\/versions)?\/?$/
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i

function rustProxyEnabled(name: string) {
  const value = process.env[name]
  if (value === undefined || value === '0') return false
  if (value === '1') return true
  throw new Error(name + ' must be 0 or 1')
}

// The public, session and project routes have independent development switches.
function rustDevProxy(): Plugin {
  let publicEnabled = false
  let sessionsEnabled = false
  let projectsEnabled = false
  let port = '18080'
  return {
    name: 'keepsave-rust-dev-proxy',
    apply: 'serve',
    // Validate before Vite allocates its HTTP server and watchers.
    config() {
      publicEnabled = rustProxyEnabled('KEEPSAVE_RUST_PUBLIC_PROXY')
      sessionsEnabled = rustProxyEnabled('KEEPSAVE_RUST_SESSION_PROXY')
      projectsEnabled = rustProxyEnabled('KEEPSAVE_RUST_PROJECT_PROXY')
      if (!publicEnabled && !sessionsEnabled && !projectsEnabled) return
      port = process.env.KEEPSAVE_RUST_PUBLIC_PORT ?? '18080'
      if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
        throw new Error('KEEPSAVE_RUST_PUBLIC_PORT must be a port between 1 and 65535')
      }
    },
    configureServer(server) {
      if (!publicEnabled && !sessionsEnabled && !projectsEnabled) return
      const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
      const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? ''
        const pathname = url.split('?', 1)[0]
        // Classify the same decoded path the Go router would see. Only the
        // canonical, unencoded spelling can be sent to a protected Rust route.
        let decoded = pathname
        const projectGet = projectsEnabled && req.method === 'GET'
        if ((sessionsEnabled || projectGet) && pathname.includes('%')) {
          try { decoded = decodeURIComponent(pathname) }
          catch { return reject(400, 'Invalid request path') }
        }
        const sessionRoute = sessionsEnabled && [sessionsPath, logoutPath].some(
          path => decoded === path || decoded.startsWith(path + '/'),
        )
        const projectRoute = projectGet ? projectMetadata.exec(decoded) ?? projectMetadata.exec(pathname) : null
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
          if (decoded !== pathname) return reject(404, route)
          const scheme = 'encrypted' in req.socket && req.socket.encrypted ? 'https://' : 'http://'
          const origin = req.headers.origin
          if (!local || (origin !== undefined && origin !== scheme + host)) {
            return reject(403, sessionRoute ? 'Local session request required' : 'Local project request required')
          }
          if (sessionRoute) {
            const allowed = (req.method === 'GET' && pathname === sessionsPath)
              || (req.method === 'POST' && pathname === logoutPath)
              || (req.method === 'DELETE' && revokePath.test(pathname))
            if (!allowed) return reject(404, route)
          }
          if (hasBody || (req.headersDistinct.authorization?.length ?? 0) > 1) {
            return reject(400, sessionRoute ? 'Invalid session request' : 'Invalid project request')
          }
          if (projectRoute) {
            const [, project, secret] = projectRoute
            if (!uuid.test(project) || (secret && !uuid.test(secret)) || pathname.endsWith('/')) {
              return reject(404, route)
            }
            if (secret) {
              const keys = req.headersDistinct['x-api-key'] ?? []
              if (keys.length > 1) return reject(400, 'Invalid project request')
              if (keys[0]) headers['X-API-Key'] = keys[0]
              const environment = new URLSearchParams(url.slice(pathname.length)).get('environment')
              if (environment) {
                if (!/^(alpha|uat|prod)$/i.test(environment)) return reject(400, 'Invalid environment')
                upstreamPath += '?environment=' + environment
              }
            }
          }
          // Go ignores API keys on project detail and gives a nonempty key
          // priority over Bearer on history. Send only the selected credential.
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
        // node:http does not follow redirects or replay an interrupted write.
        const unavailable = () => reject(502, sessionRoute ? 'Rust session API unavailable'
          : projectRoute ? 'Rust project API unavailable' : 'Rust public API unavailable')
        const upstream = request({
          hostname: '127.0.0.1', port, path: upstreamPath, method: req.method, headers,
          signal: AbortSignal.timeout(5000),
        }, (reply) => {
          const status = reply.statusCode ?? 502
          if (protectedRoute && status >= 200 && status < 400
            && status !== (req.method === 'GET' ? 200 : 204)) {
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
        upstream.end()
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
