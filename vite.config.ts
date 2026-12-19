import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Front end is a pure React 19 SPA. In dev, /api is proxied to the Hono server.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@shared': fileURLToPath(new URL('./shared', import.meta.url)),
    },
  },
  server: {
    port: 5173,
    // Never file-watch the data dir — it holds the SQLite DB and ~46k logo PNGs
    // (data/logos/<EX>/<CODE>.png), which otherwise blows past the inotify watcher
    // limit (ENOSPC) and crashes the dev server.
    watch: {
      ignored: ['**/data/**'],
    },
    proxy: {
      '/api': {
        target: 'http://localhost:8787',
        changeOrigin: true,
        // Proxy WebSocket upgrades too (the browser-bridge lives at /api/agent-bridge),
        // so the dev site origin (:5173) works for the extension just like prod.
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    rollupOptions: {
      input: { index: fileURLToPath(new URL('./index.html', import.meta.url)) },
    },
  },
})
