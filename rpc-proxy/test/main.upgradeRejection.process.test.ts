import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { type Server, createServer } from 'node:http'
import net, { type AddressInfo } from 'node:net'
import type { RpcScope } from '../../control-api/src/profileTypes.js'
import {
  MAIN_PROCESS_TIMEOUT_MS,
  type MainProcess,
  killMainProcesses,
  requiredProductionEnv,
  startMainProcess,
} from './support/mainProcess.js'

/**
 * The real `main.ts` process, raw client sockets, and one loopback upstream that
 * stands for every pod rpc-proxy can reach. The upstream counts what it receives,
 * so "0 bytes" is measured at the far end. The RPC token comes from control-api's
 * signer and the app cookie from rpc-proxy's own session route.
 */
const HOST = 'agent-x'
const APP_VIEW = '/api/v1/sandbox-ui/sandbox-recipes/r1/view/'
const DESKTOP_VIEW = `/api/v1/desktop/${HOST}/view/`
const HOST_STATUS = `/api/v1/rpc/hosts/${HOST}/status`
/** How long a client waits for an answer that never comes; a slow server still answers in time. */
const SILENCE_MS = 20_000

const pod = { connections: 0, bytes: 0 }
let controlApiCalls: string[] = []
const servers: Server[] = []
/** `closeAllConnections` forgets a socket once it was upgraded. */
const podSockets = new Set<net.Socket>()
let proxy: MainProcess
let rpcAccess = ''

async function listen(server: Server): Promise<number> {
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

function resetCounters(): void {
  Object.assign(pod, { connections: 0, bytes: 0 })
  controlApiCalls = []
}

function expectNothingUpstream(): void {
  expect({ pod, controlApiCalls }).toEqual({
    pod: { connections: 0, bytes: 0 },
    controlApiCalls: [],
  })
}

function call(method: string, path: string, headers: Record<string, string> = {}) {
  return fetch(`http://127.0.0.1:${proxy.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${rpcAccess}`, ...headers },
  })
}

async function appSessionCookie(): Promise<string> {
  const response = await call('POST', '/api/v1/sandbox-ui/sandbox-recipes/r1/session')
  const cookie = response.headers.getSetCookie()[0]
  if (!cookie) throw new Error(`the session route answered ${response.status} without a cookie`)
  return cookie.split(';')[0]!
}

function upgradeRequest(path: string, protocol: string, headers: Record<string, string>): string {
  return [
    `GET ${path} HTTP/1.1`,
    'Host: rpc-proxy.test',
    'Connection: Upgrade',
    `Upgrade: ${protocol}`,
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version: 13',
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    '\r\n',
  ].join('\r\n')
}

/** Everything the client receives until the server closes, or `closed: false` on silence. */
function upgrade(path: string, protocol: string, headers: Record<string, string> = {}) {
  return new Promise<{ raw: string; closed: boolean }>((resolve, reject) => {
    let raw = ''
    const socket = net.connect(proxy.port!, '127.0.0.1', () => {
      socket.write(upgradeRequest(path, protocol, headers))
    })
    const silence = setTimeout(() => {
      socket.destroy()
      resolve({ raw, closed: false })
    }, SILENCE_MS)
    socket.on('data', chunk => (raw += chunk.toString()))
    socket.on('error', reject)
    socket.on('close', () => {
      clearTimeout(silence)
      resolve({ raw, closed: true })
    })
  })
}

const REJECTED = { raw: 'HTTP/1.1 404 Not Found\r\n\r\n', closed: true }

beforeAll(async () => {
  const podServer = createServer((_req, res) => res.end('pod'))
  podServer.on('connection', socket => {
    podSockets.add(socket)
    pod.connections += 1
    socket.on('data', chunk => (pod.bytes += chunk.length))
  })
  // Accepts any protocol switch, so a forwarded Upgrade would succeed.
  podServer.on('upgrade', (req, socket) => {
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${req.headers.upgrade}\r\n\r\n`
    )
  })
  const podPort = await listen(podServer)

  const controlApiPort = await listen(
    createServer((req, res) => {
      controlApiCalls.push(`${req.method} ${req.url}`)
      res.setHeader('content-type', 'application/json')
      if (req.url!.includes('/internal/sandbox-ui/registry/')) {
        res.end(
          JSON.stringify({
            appRef: 'sandbox-recipes/r1',
            service: { name: 'web', namespace: 'sandbox-ui', port: podPort },
            ready: true,
            defaultPath: '/',
          })
        )
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
  )

  proxy = await startMainProcess({
    ...requiredProductionEnv(),
    RPC_PROXY_CONTROL_API_BASE_URL: `http://127.0.0.1:${controlApiPort}/api/v1`,
    RPC_PROXY_SANDBOX_UI_ALLOWED_PORTS: String(podPort),
  })
  if (proxy.port === null) throw new Error(proxy.output())

  const { signRpcAccessToken } = await import('../../control-api/src/utils/auth/rpcAuthToken.js')
  rpcAccess = signRpcAccessToken({
    sub: 'user-1',
    typ: 'user',
    teamId: 'team-1',
    role: 'member',
    // A token issued before the desktop scope was retired still carries it.
    scopes: ['host:status:read', 'sandbox:ui:view', 'desktop:view' as RpcScope],
    hostRefs: [HOST],
    jti: 'jti-1',
  })
}, MAIN_PROCESS_TIMEOUT_MS)

afterAll(async () => {
  await killMainProcesses()
  for (const socket of podSockets) socket.destroy()
  await Promise.all(
    servers.map(server => {
      server.closeAllConnections()
      return new Promise(resolve => server.close(resolve))
    })
  )
}, MAIN_PROCESS_TIMEOUT_MS)

beforeEach(resetCounters)

describe('rpc-proxy, real process', { timeout: MAIN_PROCESS_TIMEOUT_MS }, () => {
  it('witness: the app session used below reaches the pod with a plain GET', async () => {
    const cookie = await appSessionCookie()
    resetCounters()
    const response = await call('GET', APP_VIEW, { cookie })
    expect([response.status, await response.text()]).toEqual([200, 'pod'])
    expect(pod.bytes).toBeGreaterThan(0)
  })

  it.each(['websocket', 'h2c', 'made-up'])(
    'rejects Upgrade: %s to an app with a valid session',
    async protocol => {
      const cookie = await appSessionCookie()
      resetCounters()
      expect(await upgrade(APP_VIEW, protocol, { Cookie: cookie })).toEqual(REJECTED)
      expectNothingUpstream()
    }
  )

  it.each([
    ['the retired desktop view', DESKTOP_VIEW],
    ['an RPC route', HOST_STATUS],
  ])('rejects a WebSocket to %s with a valid token', async (_name, path) => {
    const headers = { Authorization: `Bearer ${rpcAccess}`, Cookie: 'clerum_desktop_session=a.b' }
    expect(await upgrade(path, 'websocket', headers)).toEqual(REJECTED)
    expectNothingUpstream()
  })

  it('rejects an anonymous WebSocket to the retired desktop view', async () => {
    expect(await upgrade(DESKTOP_VIEW, 'websocket')).toEqual(REJECTED)
    expectNothingUpstream()
  })

  it('survives clients that reset the connection after the rejection', async () => {
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        // Half-open: the client keeps its side after the server is done with it.
        const socket = net.connect({ port: proxy.port!, host: '127.0.0.1', allowHalfOpen: true })
        socket.on('error', () => undefined)
        socket.write(upgradeRequest(APP_VIEW, 'h2c', {}))
        socket.resume()
        // `close` covers a server that already died: the refused client never sees `end`.
        await new Promise(resolve => socket.once('end', resolve).once('close', resolve))
        socket.resetAndDestroy()
      })
    )
    const health = await call('GET', '/health')
    expect(health.status).toBe(200)
    expect(proxy.exitCode(), proxy.output()).toBeNull()
  })

  it.each([
    ['GET', `/api/v1/desktop/${HOST}`],
    ['POST', `/api/v1/desktop/${HOST}/session`],
    ['POST', `/api/v1/desktop/${HOST}/reconnect`],
    ['GET', DESKTOP_VIEW],
  ])('answers %s %s with the 404 of an unknown route', async (method, path) => {
    const response = await call(method, path)
    expect([response.status, await response.json()]).toEqual([404, { error: 'Not Found' }])
    expect(response.headers.getSetCookie()).toEqual([])
    expectNothingUpstream()
  })
})
