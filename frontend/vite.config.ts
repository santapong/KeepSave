import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'
import { get } from 'node:http'

// Leave the existing /api proxy in charge of all authenticated operations.
// This plugin is active only in the Vite development server.
function rustPublicProxy(): Plugin {
  return {
    name: 'keepsave-rust-public-dev-proxy',
    configureServer(server) {
      if (process.env.KEEPSAVE_RUST_PUBLIC_PROXY !== '1') return
      const port = process.env.KEEPSAVE_RUST_PUBLIC_PORT ?? '18080'
      if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
        throw new Error('KEEPSAVE_RUST_PUBLIC_PORT must be a port between 1 and 65535')
      }
      const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
      const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '').split('?', 1)[0]
        // This middleware runs before Vite's host check. Only intercept local
        // development origins. Other hosts continue through Vite normally.
        if (!loopback.has(req.socket.remoteAddress ?? '') || !localHost.test(req.headers.host ?? '') || req.method !== 'GET'
          || req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0
          || (pathname !== '/api/docs' && !/^\/api\/v1\/embed-config\/[^/\\#?]+$/.test(pathname))) {
          next()
          return
        }
        // Build the upstream request from the path alone. Never copy cookies,
        // authentication, proxy headers, request bodies or query parameters.
        const upstream = get({
          hostname: '127.0.0.1', port, path: pathname, signal: AbortSignal.timeout(5000),
        }, (reply) => {
          res.statusCode = reply.statusCode ?? 502
          for (const name of ['content-type', 'cache-control', 'retry-after',
            'x-content-type-options', 'x-frame-options', 'content-security-policy',
            'referrer-policy', 'permissions-policy', 'x-xss-protection', 'strict-transport-security']) {
            const value = reply.headers[name]
            if (value !== undefined) res.setHeader(name, value)
          }
          reply.on('error', () => res.destroy())
          reply.pipe(res)
        })
        res.on('close', () => upstream.destroy())
        upstream.on('error', () => {
          if (res.destroyed || res.headersSent) {
            res.destroy()
            return
          }
          res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end('{"error":"Rust public API unavailable"}')
        })
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), rustPublicProxy()],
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
