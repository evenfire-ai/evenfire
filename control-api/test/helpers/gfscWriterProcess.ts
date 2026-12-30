import { execFile, spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const repository = fileURLToPath(new URL('../../../', import.meta.url))

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as { port: number }
  await new Promise<void>(resolve => probe.close(() => resolve()))
  return port
}

/**
 * Compiles gfs-controller from its sources, as its image does, into `root`. CI installs its
 * dependencies for these suites, but does not build it. The layout of the repository is kept: the
 * output reads `packages/` by a relative path.
 */
async function buildInto(root: string): Promise<string> {
  const service = join(repository, 'gfs-controller')
  const out = join(root, 'gfs-controller', 'dist')
  await mkdir(join(root, 'gfs-controller'), { recursive: true })
  await symlink(join(repository, 'packages'), join(root, 'packages'))
  await symlink(join(service, 'node_modules'), join(root, 'gfs-controller', 'node_modules'))
  await promisify(execFile)(process.execPath, [
    join(service, 'node_modules', 'typescript', 'bin', 'tsc'),
    ...['-p', service, '--outDir', out, '--declaration', 'false', '--declarationMap', 'false'],
  ])
  return join(out, 'index.js')
}

/**
 * The writer of gfs-controller in its own process, with uploads in parts of 1 MiB, over a
 * temporary directory. It gets no control-api URL, so it refuses a token with an action authority.
 */
export async function startGfscWriter(input: {
  connectionString: string
  publicKey: string
  audience: string
}): Promise<{ baseUrl: string; stop: () => Promise<void> }> {
  const root = await mkdtemp(join(process.env.CODEX_SCRATCH_ROOT || tmpdir(), 'evenfire-gfsc-'))
  const storage = join(root, 'storage')
  await mkdir(storage)
  const port = await freePort()
  const child = spawn(process.execPath, [await buildInto(root)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      GFS_PORT: String(port),
      GFS_STORAGE_PATH: storage,
      GFS_STORAGE_ROLE: 'writer',
      GFS_PG_CONNECTION_STRING: input.connectionString,
      GFS_JWT_PUBLIC_KEY: input.publicKey,
      GFS_TOKEN_AUDIENCE: input.audience,
      GFS_UPLOAD_V2_ENABLED: 'true',
      GFS_UPLOAD_MIN_FREE_BYTES: '0',
      GFS_UPLOAD_PREFERRED_PART_BYTES: String(1024 * 1024),
      GFS_UPLOAD_MAX_ACTIVE_PER_SUBJECT: '100',
      GFS_UPLOAD_MAX_ACTIVE_GLOBAL: '1000',
    },
  })
  let log = ''
  child.stdout.on('data', chunk => (log += String(chunk)))
  child.stderr.on('data', chunk => (log += String(chunk)))
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
  const stop = async () => {
    child.kill('SIGTERM')
    const forced = setTimeout(() => child.kill('SIGKILL'), 5_000)
    await exited
    clearTimeout(forced)
    await rm(root, { recursive: true, force: true })
  }
  const baseUrl = `http://127.0.0.1:${port}`
  for (let attempt = 0; ; attempt += 1) {
    const ready = await fetch(`${baseUrl}/readyz`).then(
      response => response.ok,
      () => false
    )
    if (ready) return { baseUrl, stop }
    if (child.exitCode !== null || attempt > 200) {
      await stop()
      throw new Error(`gfs-controller did not start: ${log.slice(0, 1_000)}`)
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}
