import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

/** Emits sw.js with the list of built files, so the app opens without a connection. */
function serviceWorker(): Plugin {
  return {
    name: 'localsync-service-worker',
    apply: 'build',
    generateBundle(_, bundle) {
      const files = Object.keys(bundle)
        .filter((f) => /\.(js|css)$/.test(f) || /geist-latin-wght-normal.*\.woff2$/.test(f))
        .map((f) => `/${f}`)
      const shell = ['/', '/theme.js', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', ...files]
      const source = readFileSync('src/sw.js', 'utf8')
      const version = createHash('sha256').update(shell.join() + source + readFileSync('index.html') + readFileSync('public/theme.js')).digest('hex').slice(0, 12)
      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: source.replace('__VERSION__', version).replace('__SHELL__', JSON.stringify(shell)),
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), serviceWorker()],
  build: { target: 'chrome123', assetsInlineLimit: 0 },
})
