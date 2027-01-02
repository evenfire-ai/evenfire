/**
 * When the status, activity and progress streams open and end, by what is left of
 * the token. The routes, the token verifiers, and control-api's signers and Host
 * access route are the real ones, on one fake clock. The Host is a loopback server
 * that only decides when something is sent: the routes relay what it says. The two
 * real services meet in mcp-host's progressStreamClientGone.producerInterop test.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type NextFunction, type Request, type Response } from 'express'
import {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
  request as httpRequest,
} from 'node:http'
import type { Socket } from 'node:net'
import {
  type ControlApi,
  type TokenKind,
  serve,
  startControlApi,
  stop,
} from '../../test/support/controlApiHostAccess.js'
import { config } from '../config.js'
import { apiErrorHandler } from '../errorHandler.js'
import {
  createRpcHostActivityStreamRouter,
  resetHostActivityStreamRuntimeForTests,
} from '../routes/rpcHostActivityStream.js'
import { createRpcHostProgressStreamRouter } from '../routes/rpcHostProgressStream.js'
import {
  createRpcHostStatusStreamRouter,
  resetHostStatusStreamRuntimeForTests,
} from '../routes/rpcHostStatusStream.js'

const HOST = 'chatllm'
const START = Date.UTC(2027, 0, 1)
const DATA_EVERY_S = 3

const STREAMS = {
  status: { path: 'status/stream', event: 'status' },
  activity: { path: 'activity/stream', event: 'activity' },
  progress: { path: 'tasks/task-1/progress/stream', event: 'llm_in_progress' },
} as const
type StreamName = keyof typeof STREAMS
const ALL = Object.keys(STREAMS) as StreamName[]
const EVENT_STREAMS = ['activity', 'progress'] as const
const TOKENS = ['resource', 'rpc'] as const
/** The upstream timeout of production, and the default of the others. */
const TIMEOUTS = [60, 8] as const

let controlApi: ControlApi
let proxy: { url: string; server: Server }
let host: { url: string; server: Server }
/** The connections that the Host has with rpc-proxy, streams only. */
let upstream: ServerResponse[]
/** Whether the Host answers a stream with its headers. */
let hostAnswers: boolean
/** How long control-api takes to answer the resolve. */
let resolveTakesS: number
let resolves: number
/** The connections of the clients, one for each request. */
let sockets: Socket[]
/** How much the Host says in each status. */
let statusServers: number
/** What the routes gave to the error handler, which closes the connection. */
let routeErrors: unknown[]
let clients: Client[]
let warn: ReturnType<typeof vi.spyOn>
const realFetch = globalThis.fetch
const realTimeoutMs = config.upstreamTimeoutMs

const now = () => (Date.now() - START) / 1_000

beforeAll(async () => {
  controlApi = await startControlApi(HOST)
  const app = express()
  app.use((req, _res, next) => {
    sockets.push(req.socket)
    next()
  })
  app.use(createRpcHostStatusStreamRouter())
  app.use(createRpcHostActivityStreamRouter())
  app.use(createRpcHostProgressStreamRouter())
  app.use((error: unknown, _req: Request, _res: Response, next: NextFunction) => {
    routeErrors.push(error)
    next(error)
  })
  app.use(apiErrorHandler)
  proxy = await serve(app)
  const hostApp = express()
  hostApp.get('/v1/runtime/status', (_req, res) => {
    const mcpServers = Array.from({ length: statusServers }, (_, index) => ({
      name: `server-${index}`,
      status: 'connected',
      toolCount: 1,
    }))
    res.json({ agent: { state: 'idle' }, queue: { pending: 0 }, pendingApprovals: [], mcpServers })
  })
  hostApp.use((_req, res) => {
    upstream.push(res)
    if (!hostAnswers) return
    res.setHeader('content-type', 'text/event-stream')
    res.flushHeaders()
  })
  host = await serve(hostApp)
}, 120_000)

afterAll(async () => {
  await Promise.all([controlApi.close(), stop(proxy.server), stop(host.server)])
})

beforeEach(() => {
  resetHostActivityStreamRuntimeForTests()
  resetHostStatusStreamRuntimeForTests()
  upstream = []
  clients = []
  hostAnswers = true
  resolveTakesS = 0
  resolves = 0
  sockets = []
  statusServers = 0
  routeErrors = []
  controlApi.sessionLive = true
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input))
    if (!String(input).startsWith(config.controlApiBaseUrl)) {
      return realFetch(host.url + url.pathname, init)
    }
    const answer = await realFetch(controlApi.baseUrl + url.pathname.replace(/^.*?\/rpc/, '/rpc'), {
      ...init,
      signal: undefined,
    })
    resolves += 1
    if (resolveTakesS > 0) await new Promise(done => setTimeout(done, resolveTakesS * 1_000))
    return answer
  }) as typeof fetch
  vi.useFakeTimers({
    now: START,
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  })
})

afterEach(async () => {
  for (const client of clients) client.leave()
  await settle()
  const errors = routeErrors
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  globalThis.fetch = realFetch
  config.upstreamTimeoutMs = realTimeoutMs
  // No end of a stream is an error, whoever ends it.
  expect(errors).toEqual([])
})

type Client = {
  status: number
  headers: IncomingHttpHeaders
  text: string
  endedAt?: number
  leave: () => void
  /** Stops reading, and reads again. */
  pause: () => void
  resume: () => void
}

/** What the client reads of a stream. */
function connect(stream: StreamName, token: string): Client {
  let incoming: IncomingMessage | undefined
  const client: Client = {
    status: 0,
    headers: {},
    text: '',
    leave: () => call.destroy(),
    pause: () => incoming!.pause(),
    resume: () => incoming!.resume(),
  }
  const call = httpRequest(
    `${proxy.url}/rpc/hosts/${HOST}/${STREAMS[stream].path}`,
    { headers: { authorization: `Bearer ${token}` } },
    response => {
      incoming = response
      client.status = response.statusCode!
      client.headers = response.headers
      response.on('data', chunk => (client.text += String(chunk)))
      response.on('end', () => (client.endedAt = now()))
      response.on('error', () => undefined)
    }
  )
  // A client that leaves is not an error of the test.
  call.on('error', () => undefined)
  call.end()
  clients.push(client)
  return client
}
const names = (client: Client) => [...client.text.matchAll(/^event: (\S+)$/gm)].map(m => m[1])
const count = (client: Client, event: string) => names(client).filter(name => name === event).length
const lastReason = (client: Client) => client.text.match(/"reason":"([^"]+)"\}\s*$/)?.[1]

/** Lets the sockets settle without moving the clock. */
async function settle(turns = 15): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await new Promise<void>(done => setImmediate(done))
}
/** Waits on the real clock for something that sockets bring. */
async function until(isTrue: () => boolean, what: string): Promise<void> {
  const giveUpAt = performance.now() + 4_000
  while (!isTrue()) {
    if (performance.now() > giveUpAt) throw new Error(`never happened: ${what}`)
    await settle(1)
  }
}
async function pass(seconds: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(seconds * 1_000)
  await settle()
}

const FRAMES = {
  activity: 'event: activity\ndata: {"type":"task.started"}\n\n',
  progress: 'event: llm_in_progress\ndata: {"elapsedMs":1}\n\n',
  terminal: 'event: terminal\ndata: {"taskId":"task-1","status":"completed"}\n\n',
  closed: 'event: closed\ndata: {"reason":"authority_expired"}\n\n',
}
const say = (frame: string) => upstream.at(-1)!.write(frame)

/** Opens the stream and waits until it is one, or until it is refused. */
async function open(stream: StreamName, token: string): Promise<Client> {
  const connections = upstream.length
  const client = connect(stream, token)
  await until(() => client.status === 200 || client.endedAt !== undefined, 'an answer')
  if (stream !== 'status' && client.status === 200) {
    await until(() => upstream.length > connections || client.endedAt !== undefined, 'the Host')
  }
  return client
}
const issueAged = (kind: TokenKind, ttlSeconds: number, ageSeconds: number): string => {
  const token = controlApi.issue(kind, ttlSeconds)
  vi.setSystemTime(Date.now() + ageSeconds * 1_000)
  return token
}
const marginOf = (stream: StreamName, timeoutS: number) => (stream === 'status' ? timeoutS + 5 : 10)

const EXPIRING = { error: 'Unauthorized', code: 'token_expiring' }
function expectRefused(client: Client): void {
  expect([client.status, JSON.parse(client.text)]).toEqual([401, EXPIRING])
  expect(client.headers['content-type']).toMatch(/^application\/json/)
}

const ENDING = [
  // [token, its life, upstream timeout, when the status stream ends, by the poll of every 3 s]
  ['resource', 120, 60, 60],
  ['resource', 120, 8, 111],
  ['rpc', 300, 60, 240],
  ['rpc', 300, 8, 291],
] as const

describe('a stream opened with a new token', () => {
  it.each(ENDING)(
    '%s token of %i s, upstream timeout of %i s: gives data until its end',
    async (kind, life, timeoutS, statusEnds) => {
      config.upstreamTimeoutMs = timeoutS * 1_000
      const token = controlApi.issue(kind, life)
      const streams = {
        status: await open('status', token),
        activity: await open('activity', token),
        progress: await open('progress', token),
      }
      const [activityHost, progressHost] = upstream as [ServerResponse, ServerResponse]
      const ends = { status: statusEnds, activity: life, progress: life }
      // One every 3 s; the status stream sends the first at once.
      const dataBy = (name: StreamName, at: number) =>
        Math.min(at, ends[name] - DATA_EVERY_S) / DATA_EVERY_S + (name === 'status' ? 1 : 0)
      for (let at = DATA_EVERY_S; at <= life + DATA_EVERY_S; at += DATA_EVERY_S) {
        await pass(DATA_EVERY_S)
        // The Host does not know about the token: it goes on after its end.
        if (!activityHost.destroyed) activityHost.write(FRAMES.activity)
        if (!progressHost.destroyed) progressHost.write(FRAMES.progress)
        // Each step waits for its data and its ends: the next would skip a slow poll.
        for (const name of ALL) {
          const client = streams[name]
          const isThere = () =>
            count(client, STREAMS[name].event) >= dataBy(name, at) &&
            (at < ends[name] || client.endedAt !== undefined)
          await until(isThere, `the ${name} stream at ${at} s`)
        }
      }
      for (const name of ALL) {
        const client = streams[name]
        expect(client.endedAt, name).toBe(ends[name])
        expect(names(client).slice(-2), name).toEqual(['auth-expired', 'closed'])
        expect(lastReason(client), name).toBe('auth-expired')
        expect(count(client, STREAMS[name].event), name).toBe(dataBy(name, ends[name]))
      }
      // The connections with the Host ended too.
      expect([activityHost.destroyed, progressHost.destroyed]).toEqual([true, true])
      expect(vi.getTimerCount()).toBe(0)
    },
    60_000
  )

  it('is not cut at once when the token lives longer than a timer can wait', async () => {
    const client = await open('progress', controlApi.issue('rpc', 30 * 24 * 3_600))
    await pass(5)
    say(FRAMES.progress)
    await until(() => count(client, 'llm_in_progress') === 1, 'the data')
    expect(client.endedAt).toBeUndefined()
  })

  it('outlives its session no longer than the token, and then none opens', async () => {
    const token = controlApi.issue('resource', 120)
    const client = await open('progress', token)
    await pass(30)
    controlApi.sessionLive = false
    say(FRAMES.progress)
    await until(() => count(client, 'llm_in_progress') === 1, 'the data')
    await pass(89)
    expect([count(client, 'llm_in_progress'), client.endedAt]).toEqual([1, undefined])
    const later = await open('progress', controlApi.issue('resource', 120))
    expect([later.status, JSON.parse(later.text)]).toEqual([
      401,
      { error: 'Unauthorized', code: 'session_not_live' },
    ])
    await pass(1)
    await until(() => client.endedAt !== undefined, 'the end')
    expect(client.endedAt).toBe(120)
  })
})

describe('what must be left of the token to open', () => {
  const CASES = ALL.flatMap(stream =>
    TIMEOUTS.flatMap(timeoutS => TOKENS.map(kind => ({ stream, timeoutS, kind })))
  )

  it.each(CASES)('$stream, timeout of $timeoutS s, $kind token', async c => {
    config.upstreamTimeoutMs = c.timeoutS * 1_000
    const life = c.kind === 'rpc' ? 300 : 120
    const margin = marginOf(c.stream, c.timeoutS)
    expectRefused(await open(c.stream, issueAged(c.kind, life, life - margin + 1)))
    expect([resolves, upstream.length]).toEqual([1, 0])
    vi.setSystemTime(START)
    const client = await open(c.stream, issueAged(c.kind, life, life - margin))
    expect(client.status).toBe(200)
    if (c.stream === 'status') await until(() => count(client, 'status') === 1, 'a status')
    expect(warn).not.toHaveBeenCalled()
  })

  it.each(ALL)('%s: it is looked at after the resolve, which takes time', async stream => {
    resolveTakesS = 115
    const client = connect(stream, controlApi.issue('resource', 120))
    await until(() => resolves === 1, 'the resolve')
    await pass(114)
    expect(client.status).toBe(0)
    await pass(1)
    await until(() => client.endedAt !== undefined, 'the answer')
    expectRefused(client)
    expect(upstream).toEqual([])
  })

  it('is not asked when no token would have it: the stream opens and ends', async () => {
    config.upstreamTimeoutMs = 60_000
    const client = await open('status', controlApi.issue('resource', 60))
    await until(() => client.endedAt !== undefined, 'the end')
    expect([client.status, names(client)]).toEqual([200, ['open', 'auth-expired', 'closed']])
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]![0]).toBe(
      '[RPC_PROXY] status stream opened with a token about to expire: tokens live 60 s, it needs 70 s'
    )
  })

  const SHORT = ALL.flatMap(stream =>
    TIMEOUTS.flatMap(timeoutS => [0, 4, 5, 6].map(extra => ({ stream, timeoutS, extra })))
  )
  it.each(SHORT)(
    '$stream, timeout of $timeoutS s, tokens that outlive the margin by $extra s: a new one opens',
    async ({ stream, timeoutS, extra }) => {
      config.upstreamTimeoutMs = timeoutS * 1_000
      const life = marginOf(stream, timeoutS) + extra
      const token = controlApi.issue('resource', life)
      // As late as a new token gets here.
      resolveTakesS = Math.min(extra + 1, 5)
      const client = connect(stream, token)
      await until(() => resolves === 1, 'the resolve')
      await pass(resolveTakesS)
      await until(() => client.status > 0, 'an answer')
      expect(client.status).toBe(200)
      client.leave()
      await settle()

      // An old one is refused only where the next one is sure to pass.
      resolveTakesS = 0
      const old = await open(stream, issueAged('resource', life, extra + 1))
      expect(old.status).toBe(extra >= 5 ? 401 : 200)
    }
  )
})

describe('the end of the token meets something else', () => {
  it.each(EVENT_STREAMS)('%s: the Host has not answered yet', async stream => {
    hostAnswers = false
    const client = await open(stream, controlApi.issue('resource', 120))
    await pass(119)
    expect([client.endedAt, upstream[0]!.destroyed]).toEqual([undefined, false])
    await pass(1)
    await until(() => upstream[0]!.destroyed && client.endedAt !== undefined, 'both ends')
    expect([client.endedAt, names(client)]).toEqual([120, ['auth-expired', 'closed']])
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(EVENT_STREAMS)('%s: the answer of the Host was on its way', async stream => {
    const redirected = globalThis.fetch
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const answer = await redirected(input as string, init)
      if (!String(input).startsWith(config.controlApiBaseUrl)) {
        await new Promise(done => setTimeout(done, 121_000))
      }
      return answer
    }) as typeof fetch
    const client = await open(stream, controlApi.issue('resource', 120))
    // The answer reaches rpc-proxy before the clock moves, and its caller after the end.
    await settle(100)
    await pass(120)
    await until(() => client.endedAt !== undefined, 'the end')
    await pass(5)
    expect([client.endedAt, names(client)]).toEqual([120, ['auth-expired', 'closed']])
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['progress', FRAMES.terminal, ['terminal', 'closed'], 'terminal'],
    ['activity', FRAMES.closed, ['open', 'closed'], 'upstream-closed'],
  ] as const)('%s: the Host ended it just before', async (stream, frame, events, reason) => {
    // Shorter than the idle limit of the activity stream.
    const client = await open(stream, controlApi.issue('rpc', 50))
    await vi.advanceTimersByTimeAsync(49_999)
    say(frame)
    await until(() => client.endedAt !== undefined, 'the end')
    await pass(5)
    expect([names(client), lastReason(client)]).toEqual([events, reason])
  })

  it.each([
    ['progress', FRAMES.progress + FRAMES.terminal, ['auth-expired', 'closed']],
    ['activity', FRAMES.activity + FRAMES.closed, ['open', 'auth-expired', 'closed']],
  ] as const)('%s: what the Host said was still in the socket', async (stream, said, events) => {
    const client = await open(stream, controlApi.issue('rpc', 50))
    if (stream === 'activity') await until(() => count(client, 'open') === 1, 'the open event')
    // The first read of the socket comes after the timer of the token.
    say(said)
    vi.advanceTimersByTime(50_000)
    await until(() => client.endedAt !== undefined, 'the end')
    await pass(5)
    expect([names(client), lastReason(client)]).toEqual([events, 'auth-expired'])
  })

  it.each(EVENT_STREAMS)('%s: the client left before the Host answered', async stream => {
    hostAnswers = false
    const client = await open(stream, controlApi.issue('resource', 120))
    client.leave()
    await until(() => upstream[0]!.destroyed, 'the end of the call to the Host')
    // Those of the HTTP client end by themselves; that of the token would take 120 s.
    await pass(5)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(ALL)('%s: the client left during the resolve', async stream => {
    resolveTakesS = 9
    const client = connect(stream, controlApi.issue('resource', 120))
    await until(() => resolves === 1, 'the resolve')
    await pass(8)
    client.leave()
    await until(() => sockets[0]!.destroyed, 'the end of the connection')
    await pass(1)
    await pass(5)
    expect([upstream.length, vi.getTimerCount()]).toEqual([0, 0])
    // Nor does it keep the place of the only stream that a user has for a Host.
    resolveTakesS = 0
    expect((await open(stream, controlApi.issue('resource', 120))).status).toBe(200)
  })
})

describe('a client that does not read', () => {
  /** More than the system takes for a client that does not read. */
  const MUCH_BYTES = 16_000_000
  const much = (event: string) => `event: ${event}\ndata: {"note":"${'x'.repeat(MUCH_BYTES)}"}\n\n`
  const MUCH = much('llm_in_progress')
  /** What rpc-proxy wrote and the system has not taken: the end of the stream waits behind it. */
  const unsentBytes = () => sockets[0]!.writableLength

  /**
   * Fills the socket of a client that stopped reading: it cannot get the end of the
   * stream. All in one event: the activity stream ends itself at the first write that
   * waits, and the system could still take the rest of a burst of small ones. The
   * response would then finish, with nothing left to cut.
   */
  async function fill(stream: StreamName, client: Client): Promise<void> {
    // The first poll, or the next one could find it on its way and be skipped.
    if (stream === 'status') await until(() => count(client, 'status') === 1, 'a status')
    client.pause()
    if (stream === 'status') {
      statusServers = 150_000
      await pass(DATA_EVERY_S)
    } else {
      say(much(STREAMS[stream].event))
    }
    await until(() => unsentBytes() >= MUCH_BYTES, 'a full client')
    statusServers = 0
    if (stream === 'activity') await until(() => upstream[0]!.destroyed, 'the end of the stream')
  }

  it.each(ALL)('%s: is disconnected 5 s after its token expires', async stream => {
    // The largest event that the activity stream relays.
    vi.stubEnv('MCP_HOST_ACTIVITY_MAX_EVENT_BYTES', String(2 * MUCH_BYTES))
    const client = await open(stream, controlApi.issue('resource', 120))
    await fill(stream, client)
    while (now() < 123) await pass(DATA_EVERY_S)
    await pass(1)
    expect([now(), sockets[0]!.destroyed]).toEqual([124, false])
    expect(unsentBytes()).toBeGreaterThan(0)
    await pass(1)
    expect(sockets[0]!.destroyed).toBe(true)
    client.resume()
    await settle(200)
    expect(names(client)).not.toContain('closed')
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['120 s', 120],
    ['longer than a timer can wait', 30 * 24 * 3_600],
  ])('and one that is only slow gets the end of its task, token of %s', async (_label, life) => {
    const client = await open('progress', controlApi.issue('rpc', life))
    client.pause()
    say(MUCH + FRAMES.terminal)
    await until(() => upstream[0]!.destroyed, 'the end of the task')
    await pass(60)
    client.resume()
    await until(() => client.endedAt !== undefined, 'the end')
    expect([names(client), client.text.length > MUCH.length]).toEqual([
      ['llm_in_progress', 'terminal', 'closed'],
      true,
    ])
  })
})
