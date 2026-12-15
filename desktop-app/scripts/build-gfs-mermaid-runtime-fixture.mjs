import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const uiRoot = path.join(root, 'ui')
const indexHtml = readFileSync(path.join(uiRoot, 'index.html'), 'utf8')
const cspMeta = /<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/.exec(indexHtml)?.[0]
if (!cspMeta) throw new Error('ui/index.html has no Content-Security-Policy meta')

await build({
  configFile: path.join(uiRoot, 'vite.config.ts'),
  logLevel: 'silent',
  plugins: [
    {
      name: 'inject-production-csp',
      transformIndexHtml: html => html.replace('<head>', `<head>\n    ${cspMeta}`),
    },
  ],
  build: {
    outDir: path.join(root, 'out', 'gfs-mermaid-runtime-fixture'),
    emptyOutDir: true,
    reportCompressedSize: false,
    rollupOptions: { input: path.join(uiRoot, 'gfs-mermaid-preview.html') },
  },
})

console.log('GFS_MERMAID_RUNTIME_FIXTURE_BUILT')
