import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'
import { request } from 'node:http'

const sessionsPath = '/api/v1/account/sessions'
const logoutPath = '/api/v1/auth/logout'
const revokePath = /^\/api\/v1\/account\/sessions\/[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i

function rustProxyEnabled(name: string) {
  const value = process.env[name]
  if (value === undefined || value === '0') return false
  if (value === '1') return true
  throw new Error(name + ' must be 0 or 1')
}

// Separate development switches keep the credential-free public bridge usable
// without delegating session reads or writes to the Rust listener.
function rustDevProxy(): Plugin {
  let publicEnabled = false
  let sessionsEnabled = false
  let port = '18080'
  return {
    name: 'keepsave-rust-dev-proxy',
    apply: 'serve',
    // Validate before Vite allocates its HTTP server and watchers.
    config() {
      publicEnabled = rustProxyEnabled('KEEPSAVE_RUST_PUBLIC_PROXY')
      sessionsEnabled = rustProxyEnabled('KEEPSAVE_RUST_SESSION_PROXY')
      if (!publicEnabled && !sessionsEnabled) return
      port = process.env.KEEPSAVE_RUST_PUBLIC_PORT ?? '18080'
      if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
        throw new Error('KEEPSAVE_RUST_PUBLIC_PORT must be a port between 1 and 65535')
      }
    },
    configureServer(server) {
      if (!publicEnabled && !sessionsEnabled) return
      const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
      const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '').split('?', 1)[0]
        // Classify the same decoded path the Go router would see. Only the
        // canonical, unencoded spelling can be sent to the Rust session API.
        let decoded = pathname
        if (sessionsEnabled && pathname.includes('%')) {
          try { decoded = decodeURIComponent(pathname) }
          catch { return reject(400, 'Invalid request path') }
        }
        const sessionRoute = sessionsEnabled && [sessionsPath, logoutPath].some(
          path => decoded === path || decoded.startsWith(path + '/'),
        )
        const publicRoute = publicEnabled && req.method === 'GET'
          && (pathname === '/api/docs' || /^\/api\/v1\/embed-config\/[^/\\#?]+$/.test(pathname))
        if (!sessionRoute && !publicRoute) return next()

        function reject(status: number, message: string) {
          if (res.destroyed || res.headersSent) return res.destroy()
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ error: message }))
        }

        // This middleware runs ahead of Vite's own host checks. A malformed
        // session operation must never fall through to a different backend.
        const host = req.headers.host ?? ''
        const local = loopback.has(req.socket.remoteAddress ?? '') && localHost.test(host)
        const hasBody = !!req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0
        if (sessionRoute) {
          if (decoded !== pathname) return reject(404, 'Session route unavailable')
          const scheme = 'encrypted' in req.socket && req.socket.encrypted ? 'https://' : 'http://'
          const origin = req.headers.origin
          if (!local || (origin !== undefined && origin !== scheme + host)) {
            return reject(403, 'Local session request required')
          }
          const allowed = (req.method === 'GET' && pathname === sessionsPath)
            || (req.method === 'POST' && pathname === logoutPath)
            || (req.method === 'DELETE' && revokePath.test(pathname))
          if (!allowed) return reject(404, 'Session route unavailable')
          if (hasBody || (req.headersDistinct.authorization?.length ?? 0) > 1) {
            return reject(400, 'Invalid session request')
          }
        } else if (!local || hasBody) {
          return next()
        }

        if (Number(port) === req.socket.localPort) return reject(502, 'Rust proxy port conflict')
        // Reconstruct one request. Only the session paths carry Authorization.
        // node:http does not follow redirects or replay an interrupted write.
        const unavailable = () => reject(502, sessionRoute ? 'Rust session API unavailable' : 'Rust public API unavailable')
        const upstream = request({
          hostname: '127.0.0.1', port, path: pathname, method: req.method,
          headers: sessionRoute && req.headers.authorization ? { Authorization: req.headers.authorization } : {},
          signal: AbortSignal.timeout(5000),
        }, (reply) => {
          const status = reply.statusCode ?? 502
          if (sessionRoute && status >= 200 && status < 400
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
          if (sessionRoute) res.setHeader('Cache-Control', 'no-store')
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
