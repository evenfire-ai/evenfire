import { type ChildProcess, spawn } from 'node:child_process'
import { resolve as resolvePath } from 'node:path'

const RPC_PROXY_DIR = resolvePath(__dirname, '../..')

/** Bound on a stuck process, not an expected duration: it starts through `tsx`. */
export const MAIN_PROCESS_TIMEOUT_MS = 120_000

/** The settings a production deployment must provide, all of them and nothing else required. */
export function requiredProductionEnv(): Record<string, string> {
  return {
    RPC_PROXY_JWT_PUBLIC_KEY: process.env.RPC_PROXY_JWT_PUBLIC_KEY!,
    RPC_PROXY_CORS_ORIGIN: 'https://ui.example.test',
    RPC_PROXY_JWT_ISSUER: 'control-api',
    RPC_PROXY_JWT_AUDIENCE: 'rpc-proxy',
    RPC_PROXY_CONTROL_API_BASE_URL: 'http://127.0.0.1:9/api/v1',
    RPC_PROXY_CONTROL_API_SERVICE_TOKEN: 'synthetic-service-token',
    RPC_PROXY_OAUTH_CALLBACK_BASE_URL: 'https://oauth.example.test',
    RPC_PROXY_HOST_NAMESPACE: 'mcp-host',
    RPC_PROXY_SANDBOX_UI_COOKIE_SECRET: 'synthetic-sandbox-ui-cookie-secret',
  }
}

export type MainProcess = {
  /** The listening port, or null when the process exited instead of starting. */
  port: number | null
  exitCode: () => number | null
  output: () => string
}

const children = new Set<ChildProcess>()

/** Runs the real `src/main.ts` in production mode with exactly `env` plus PATH. */
export function startMainProcess(env: Record<string, string>): Promise<MainProcess> {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--import', './test/support/mainProcessPreload.mjs', 'src/main.ts'],
    {
      cwd: RPC_PROXY_DIR,
      env: { PATH: process.env.PATH!, NODE_ENV: 'production', RPC_PROXY_PORT: '0', ...env },
      stdio: 'pipe',
    }
  )
  children.add(child)
  let output = ''
  const result = (port: number | null): MainProcess => ({
    port,
    exitCode: () => child.exitCode,
    output: () => output,
  })
  return new Promise((resolve, reject) => {
    const read = (chunk: Buffer) => {
      output += chunk.toString()
      const port = /MAIN_PROCESS_PORT=(\d+)/.exec(output)?.[1]
      if (port) resolve(result(Number(port)))
    }
    child.stdout!.on('data', read)
    child.stderr!.on('data', read)
    child.once('error', reject)
    child.once('close', () => resolve(result(null)))
  })
}

export async function killMainProcesses(): Promise<void> {
  await Promise.all(
    [...children].map(child => {
      children.delete(child)
      if (child.exitCode !== null || child.signalCode !== null) return undefined
      const closed = new Promise(resolve => child.once('close', resolve))
      child.kill('SIGKILL')
      return closed
    })
  )
}
