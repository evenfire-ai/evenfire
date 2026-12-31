import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import net from 'node:net'
import { join } from 'node:path'

export type CommandRun = { code: number | null; stdout: string; stderr: string }

// The PostgreSQL lane runs source tests without building control-api, so the real
// entry points run through the declared ts-node. As CommonJS, because ts-node does not
// find the sources of an import() that Node.js itself does.
const entryPoint = (file: string) =>
  `require('ts-node').register({project:'./tsconfig.json',experimentalResolver:true,transpileOnly:true,compilerOptions:{module:'CommonJS',moduleResolution:'Node'}});require('./src/${file}')`

/**
 * Runs an entry point of `src/` as a Job in the cluster does, with the login of the
 * migration in `connectionString`. Whoever reads the outputs in `closed` has gone before
 * anything is written to them.
 */
export async function runCommand(
  file: string,
  args: string[],
  connectionString: string,
  { env = {}, closed = [] }: { env?: NodeJS.ProcessEnv; closed?: ('stdout' | 'stderr')[] } = {}
): Promise<CommandRun> {
  const url = new URL(connectionString)
  // The first argument is where the name of the script would be.
  const child = spawn(process.execPath, ['-e', entryPoint(file), 'script', ...args], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      LOG_LEVEL: 'trace',
      TRACING_ENVIRONMENT: 'test',
      CONTROL_API_MIGRATION_PG_HOST: url.hostname,
      CONTROL_API_MIGRATION_PG_PORT: url.port,
      POSTGRES_USER: decodeURIComponent(url.username),
      POSTGRES_PASSWORD: decodeURIComponent(url.password),
      POSTGRES_DB: url.pathname.slice(1),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  })
  const run: CommandRun = { code: null, stdout: '', stderr: '' }
  child.stdout.on('data', chunk => (run.stdout += String(chunk)))
  child.stderr.on('data', chunk => (run.stderr += String(chunk)))
  for (const output of closed) child[output].destroy()
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => {
      run.code = code
      resolve()
    })
  })
  return run
}

/**
 * For the `env` of a command whose pool does this once it is closed. The file goes into
 * `folder`.
 */
export async function afterClosing(folder: string, text: string): Promise<NodeJS.ProcessEnv> {
  const preload = join(folder, `${randomUUID()}.cjs`)
  await writeFile(
    preload,
    `const { Pool } = require('node:module').createRequire(process.cwd() + '/package.json')('pg')
     const { end } = Pool.prototype
     Pool.prototype.end = async function () {
       await end.call(this)
       ${text}
     }`
  )
  return { NODE_OPTIONS: `--require ${preload}` }
}

/**
 * PostgreSQL behind a connection that is cut at the `nth` COMMIT: before it arrives, or
 * after it is done and before anybody hears of it.
 */
export async function cutAtCommit(
  connectionString: string,
  { nth, arrives }: { nth: number; arrives: boolean }
) {
  const target = new URL(connectionString)
  const sockets = new Set<net.Socket>()
  let commits = 0
  const server = net.createServer(front => {
    const back = net.connect(Number(target.port || 5432), target.hostname)
    const cut = () => {
      front.destroy()
      back.destroy()
    }
    for (const socket of [front, back]) {
      sockets.add(socket)
      socket.on('error', () => {})
      socket.on('close', cut)
    }
    back.on('data', chunk => {
      if (commits === nth) cut()
      else front.write(chunk)
    })
    front.on('data', chunk => {
      if (chunk.includes('COMMIT\0')) commits += 1
      if (commits === nth && !arrives) cut()
      else back.write(chunk)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const proxied = new URL(connectionString)
  proxied.hostname = '127.0.0.1'
  proxied.port = String((server.address() as net.AddressInfo).port)
  return {
    connectionString: proxied.toString(),
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => server.close(resolve))
    },
  }
}
