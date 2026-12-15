// Bundles the TypeScript fixture (it imports src/, which tsc does not emit
// on its own) next to the built main process, then runs it in real Electron.
// Needs no build:main step: the page under test uses no preload.
import defaultElectronPath from 'electron'
import * as esbuild from 'esbuild'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const outfile = 'dist/native/file-host-request-guard.fixture.cjs'
await esbuild.build({
  absWorkingDir: root,
  entryPoints: ['test/native/file-host-request-guard.fixture.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  packages: 'external',
  logLevel: 'warning',
})

const childEnvironment = { ...process.env }
delete childEnvironment.ELECTRON_RUN_AS_NODE

const child = spawn(process.env.ELECTRON_EXECUTABLE_PATH || defaultElectronPath, [outfile], {
  cwd: root,
  env: childEnvironment,
  stdio: 'inherit',
})
child.on('error', error => {
  console.error(error)
  process.exitCode = 1
})
child.on('exit', code => {
  process.exitCode = code ?? 1
})
