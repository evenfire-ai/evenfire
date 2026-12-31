import { expect, it } from 'vitest'
import { spawn } from 'node:child_process'

const program = `
  require('ts-node').register({project:'./tsconfig.json',experimentalResolver:true,transpileOnly:true,compilerOptions:{module:'CommonJS',moduleResolution:'Node'}})
  const { rootLogger } = require('./src/observability/logger.ts')
  for (const line of ['one', 'two', 'three']) rootLogger.info(line)
  process.exit(4)`

/** How a command ends that writes to the log and stops at once. */
async function run({ isRead }: { isRead: boolean }) {
  const child = spawn(process.execPath, ['-e', program], {
    env: { ...process.env, CONTROL_API_LOG_TO_STDERR: 'true', LOG_LEVEL: 'info' },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => (stdout += String(chunk)))
  if (isRead) child.stderr.on('data', chunk => (stderr += String(chunk)))
  else child.stderr.destroy()
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  return { code, stdout, stderr }
}

it('the log of a command goes to stderr, whole', async () => {
  const { code, stdout, stderr } = await run({ isRead: true })
  expect({ code, stdout }).toEqual({ code: 4, stdout: '' })
  expect(stderr).toMatch(/"msg":"one"[^]*"msg":"two"[^]*"msg":"three"/)
}, 30_000)

it('a command ends as it wants when nobody reads its log', async () => {
  expect((await run({ isRead: false })).code).toBe(4)
}, 30_000)
