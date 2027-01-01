// Bundles the TypeScript fixture next to the built main process, then runs the built app in real
// Electron. Expects `npm run build` first. Everything it makes is in a temporary directory: the
// profile, the saved session, the environments and the exports. The servers are in the fixture
// itself, the keychain is a mock, and nothing is registered with the system.
import electronPath from 'electron'
import * as esbuild from 'esbuild'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const LIMIT_MS = 180_000
const root = fileURLToPath(new URL('..', import.meta.url))
const outfile = 'dist/native/session-exit.fixture.cjs'
const freePort = () =>
  new Promise(resolve => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
const rest = `http://127.0.0.1:${await freePort()}`
const rpc = `http://127.0.0.1:${await freePort()}`
const runDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'evenfire-native-exit-')))
const userData = path.join(runDir, 'user-data')
const temporary = path.join(runDir, 'tmp')
fs.mkdirSync(userData, { mode: 0o700 })
fs.mkdirSync(temporary)

let code = 1
try {
  await esbuild.build({
    absWorkingDir: root,
    entryPoints: ['test/native/session-exit.fixture.ts'],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    logLevel: 'warning',
  })

  const child = spawn(
    electronPath,
    [
      `--user-data-dir=${userData}`,
      '--evenfire-dev-isolation',
      '--use-mock-keychain',
      outfile,
      // After a crash, macOS asks whether to reopen the windows, and nobody is there to answer.
      '-ApplePersistenceIgnoreState',
      'YES',
    ],
    {
      cwd: root,
      // Nothing else of this shell: it may name another environment or ask for plain Node.
      env: {
        PATH: process.env.PATH,
        HOME: runDir,
        USER: process.env.USER,
        DISPLAY: process.env.DISPLAY,
        XAUTHORITY: process.env.XAUTHORITY,
        LANG: 'en_US.UTF-8',
        TMPDIR: temporary,
        CLERUM_DESKTOP_CONFIG_PATH: path.join(runDir, 'runtime-config.json'),
        EVENFIRE_DEV_ISOLATION: '1',
        EVENFIRE_DEV_ISOLATION_RUN_DIR: runDir,
        EVENFIRE_DEV_ISOLATION_REST_URL: rest,
        EVENFIRE_DEV_ISOLATION_RPC_URL: rpc,
        EVENFIRE_DEV_ISOLATION_TARGET: 'native-session-exit',
        EXTERNAL_REST_API_BASE_URL: rest,
        RPC_PROXY_BASE_URL: rpc,
        MEMBER_REGISTRATION_SERVICE_BASE_URL: rest,
        SESSION_EXIT_ONLY: process.argv[2] ?? '',
      },
      stdio: 'inherit',
    }
  )
  let timedOut = false
  const limit = setTimeout(() => {
    timedOut = true
    child.kill('SIGKILL')
  }, LIMIT_MS)
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill('SIGKILL'))
  code = await new Promise(resolve => {
    child.on('error', error => {
      console.error(error)
      resolve(1)
    })
    child.on('exit', exitCode => resolve(exitCode ?? 1))
  })
  clearTimeout(limit)
  if (timedOut) console.error(`session exits: no end after ${LIMIT_MS / 1000} s`)
  if (timedOut) code = 1
  // An app that ends leaves no export behind.
  const left = fs.readdirSync(temporary).filter(name => name.startsWith('evenfire-zip-'))
  if (left.length) {
    console.error(`session exits: the app left ${left.join(', ')}`)
    code = 1
  }
} finally {
  fs.rmSync(path.join(root, outfile), { force: true })
  fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
process.exitCode = code
