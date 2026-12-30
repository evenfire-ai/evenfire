/**
 * A progress stream whose client leaves while the Host still waits for the task to
 * start. Both services are the real ones: rpc-proxy's route, which cuts the stream
 * when its token expires, in front of the RPC server that main starts. The token
 * and the edge assertion are the ones of control-api's own signers and route.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { type Server, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { config } from '../../config'
import { NoopSafety } from '../../core/safety/__tests__/noopSafety'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { mainRpcTestSeams } from '../../main'
import { ensureReporter, progressReporterRegistry } from '../../progress/sseProgressReporter'
import { MessageQueue } from '../../queue/messageQueue'
import type { RPCServer } from '../../server'

type ControlApi = {
  baseUrl: string
  issue(kind: 'resource' | 'rpc', ttlSeconds: number): string
  close(): Promise<void>
}
// Loaded by path: the typecheck of mcp-host does not take in the sibling services.
type Support = {
  USER: string
  startControlApi(hostRef: string): Promise<ControlApi>
  serve(app: Express): Promise<{ url: string; server: Server }>
  stop(server: Server): Promise<void>
}
const load = (path: string) => import(`${process.cwd()}/../rpc-proxy/${path}`)

const TOKEN_LIFE_S = 120
const realFetch = globalThis.fetch
const realPort = config.serverPort

let support: Support
let controlApi: ControlApi
let proxy: { url: string; server: Server }
let rpcServer: RPCServer
let agent: { stop(): Promise<void> }
let lifecycle: TaskLifecycle
let taskId: string
let timersBefore: number

beforeAll(async () => {
  // Read when control-api loads: the assertion names the Host with its namespace.
  process.env.CONTROL_API_HOSTS_NAMESPACE = config.namespace
  support = (await load('test/support/controlApiHostAccess.ts')) as Support
  controlApi = await support.startControlApi(config.hostName)
  const { createRpcHostProgressStreamRouter } = await load('src/routes/rpcHostProgressStream.ts')
  const { createRpcRouter } = await load('src/routes/rpc.ts')
  const app = express()
  app.use(createRpcHostProgressStreamRouter())
  app.use(createRpcRouter())
  proxy = await support.serve(app)
}, 120_000)

afterAll(async () => {
  await Promise.all([controlApi.close(), support.stop(proxy.server)])
})

beforeEach(async () => {
  config.serverPort = 0
  const queue = new MessageQueue()
  lifecycle = new TaskLifecycle()
  queue.setLifecycle(lifecycle)
  const created = mainRpcTestSeams.createAgent(queue, lifecycle)
  agent = created
  mainRpcTestSeams.setAgent(created)
  mainRpcTestSeams.setMessageQueue(queue)
  mainRpcTestSeams.setTaskLifecycle(lifecycle)
  rpcServer = await mainRpcTestSeams.startRPCServer()
  const { port } = (rpcServer as unknown as { server: Server }).server.address() as AddressInfo
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const { pathname, search } = new URL(String(input))
    const base = pathname.includes('/rpc/access/') ? controlApi.baseUrl : `http://127.0.0.1:${port}`
    return realFetch(base + pathname.replace(/^.*?\/rpc\//, '/rpc/') + search, init)
  }) as typeof fetch
  // Queued and not started: nothing reports its progress yet.
  const sent = await fetchProxy('messages?async=true', {
    method: 'POST',
    body: JSON.stringify({ content: 'hi' }),
  })
  taskId = ((await sent.json()) as { taskId: string }).taskId
  expect([sent.status, lifecycle.get(taskId)?.status]).toEqual([200, 'pending'])
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  })
  timersBefore = vi.getTimerCount()
})

afterEach(async () => {
  vi.useRealTimers()
  progressReporterRegistry.get(taskId)?.dispose()
  progressReporterRegistry.delete(taskId)
  await rpcServer.stop()
  await agent.stop()
  globalThis.fetch = realFetch
  mainRpcTestSeams.setAgent(null)
  mainRpcTestSeams.setMessageQueue(null)
  mainRpcTestSeams.setTaskLifecycle(null)
  config.serverPort = realPort
})

const authorization = () => `Bearer ${controlApi.issue('resource', TOKEN_LIFE_S)}`
const fetchProxy = (path: string, init: RequestInit) =>
  realFetch(`${proxy.url}/rpc/hosts/${config.hostName}/${path}`, {
    ...init,
    headers: { authorization: authorization(), 'content-type': 'application/json' },
  })

type Client = { events: string[]; ended: boolean; leave(): void }
function openStream(): Client {
  let text = ''
  const client: Client = { events: [], ended: false, leave: () => call.destroy() }
  const call = httpRequest(
    `${proxy.url}/rpc/hosts/${config.hostName}/tasks/${taskId}/progress/stream`,
    { headers: { authorization: authorization() } },
    response => {
      response.on('data', chunk => {
        text += String(chunk)
        client.events = [...text.matchAll(/^event: (\S+)$/gm)].map(match => match[1]!)
      })
      response.on('close', () => (client.ended = true))
      response.on('error', () => undefined)
    }
  )
  // A client that leaves is not an error of the test.
  call.on('error', () => undefined)
  call.end()
  return client
}

/** Waits on the real clock for something that sockets bring. */
async function until(isTrue: () => boolean, what: string): Promise<void> {
  const giveUpAt = performance.now() + 4_000
  while (!isTrue()) {
    if (performance.now() > giveUpAt) throw new Error(`never happened: ${what}`)
    await settle(1)
  }
}
async function settle(turns = 50): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await new Promise<void>(done => setImmediate(done))
}

/** Those who wait for the task to start, each with its timer. */
const waiting = () =>
  (progressReporterRegistry as unknown as { waiters: Map<string, unknown[]> }).waiters.get(taskId)
    ?.length ?? 0
/** The task starts: its executor registers the reporter. Returns who listens to it. */
async function startTask(): Promise<() => number> {
  const reporter = ensureReporter(taskId, lifecycle, NoopSafety)
  await settle()
  return () => (reporter as unknown as { subscribers: Set<unknown> }).subscribers.size
}
/** Those left once the ones of the HTTP client, which last a second, are gone. */
async function timersLeft(): Promise<number> {
  await vi.advanceTimersByTimeAsync(5_000)
  await settle()
  return vi.getTimerCount() - timersBefore
}

describe('a progress stream whose client leaves', () => {
  it.each(['its token expires', 'the client goes away'])(
    'while the task has not started, because %s: leaves nothing behind',
    async why => {
      const client = openStream()
      await until(() => client.events.includes('waiting') && waiting() === 1, 'the wait')
      if (why === 'its token expires') {
        await vi.advanceTimersByTimeAsync(TOKEN_LIFE_S * 1_000)
        await until(() => client.ended, 'the cut')
        expect(client.events).toEqual(['waiting', 'auth-expired', 'closed'])
      } else {
        client.leave()
      }
      // It stops waiting at once, and not when the task starts.
      await until(() => waiting() === 0, 'the end of the wait')
      const subscribers = await startTask()
      expect([subscribers(), await timersLeft()]).toEqual([0, 0])
    }
  )

  it('after the task started: it stops listening', async () => {
    const client = openStream()
    await until(() => waiting() === 1, 'the wait')
    const subscribers = await startTask()
    await until(() => client.events.includes('open'), 'the open event')
    expect(subscribers()).toBe(1)
    progressReporterRegistry
      .get(taskId)!
      .reportLlmInProgress({ taskId, iteration: 1, elapsedMs: 1 })
    await until(() => client.events.includes('llm_in_progress'), 'the data')
    await vi.advanceTimersByTimeAsync(TOKEN_LIFE_S * 1_000)
    await until(() => client.ended && subscribers() === 0, 'the cut')
    expect(client.events).toEqual(['waiting', 'open', 'llm_in_progress', 'auth-expired', 'closed'])
    expect(await timersLeft()).toBe(0)
  })

  it('does not depend on the handler that waits for the task', async () => {
    let start = (): void => undefined
    const unsubscribe = vi.fn()
    rpcServer.onProgressStream(
      () => new Promise(resolve => (start = () => resolve({ unsubscribe })))
    )
    const client = openStream()
    await until(() => client.events.includes('waiting'), 'the wait')
    await vi.advanceTimersByTimeAsync(TOKEN_LIFE_S * 1_000)
    await until(() => client.ended, 'the cut')
    await settle()
    start()
    await settle()
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(await timersLeft()).toBe(0)
  })
})
