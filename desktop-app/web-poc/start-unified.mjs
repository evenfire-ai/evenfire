import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const consoleDir = path.resolve(desktop, '../control-ui')
const port = process.env.WEB_POC_PORT || '8888'
const consolePort = process.env.WEB_POC_CONSOLE_PORT || '18889'
const env = {
  ...process.env,
  EVENFIRE_WEB_POC: '1',
  NEXT_PUBLIC_EVENFIRE_WEB_POC: '1',
  UV_USE_IO_URING: '0',
  CONTROL_API_INTERNAL_URL: `http://127.0.0.1:${port}/admin-upstream`,
  WEB_POC_CONSOLE_LOCAL_URL: `http://127.0.0.1:${consolePort}`,
}
const children = [
  spawn(
    process.execPath,
    [
      'node_modules/next/dist/bin/next',
      'dev',
      '--webpack',
      '--hostname',
      '127.0.0.1',
      '--port',
      consolePort,
    ],
    { cwd: consoleDir, env, stdio: 'inherit' }
  ),
  spawn(process.execPath, ['dist-web-poc/server.mjs'], { cwd: desktop, env, stdio: 'inherit' }),
]
let stopping = false
function stop() {
  if (stopping) return
  stopping = true
  for (const child of children) child.kill('SIGTERM')
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop)
for (const child of children) {
  child.on('error', error => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
    stop()
  })
  child.on('exit', code => {
    if (!stopping) {
      process.exitCode = code || 1
      stop()
    }
  })
}
