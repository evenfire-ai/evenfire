import * as esbuild from 'esbuild'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const desktopAppDir = path.resolve(__dirname, '..')
const webConfigPath = path.join(__dirname, 'bff', 'webConfig.ts')

await esbuild.build({
  entryPoints: [path.join(__dirname, 'bff', 'server.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: path.join(desktopAppDir, 'dist-web-poc', 'server.mjs'),
  sourcemap: true,
  packages: 'external',
  plugins: [
    {
      name: 'alias-desktop-config-to-web-config',
      setup(build) {
        build.onResolve({ filter: /(^|\/)config(\.js|\.ts)?$/ }, args => {
          const resolved = path.resolve(args.resolveDir, args.path.replace(/\.js$/, '.ts'))
          if (resolved === path.join(desktopAppDir, 'src', 'config.ts')) {
            return { path: webConfigPath }
          }
          return null
        })
      },
    },
  ],
})

console.log('[web-poc] Built dist-web-poc/server.mjs successfully')
