/**
 * What a request that waits for a sleeping Host answers when the session or the
 * access is lost meanwhile, and how fresh the check is that lets it reach the
 * Host. The real routes, coordinator and control-api client run on a fake clock
 * with the production times (a hold of 48 s, a poll every 2 s, a wake every 15 s)
 * and the upstream timeout of production, 60 s. `fetch` is the only stub: a Host
 * that comes up on cue, and the answers that the real control-api routes printed.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import fc from 'fast-check'
import jwt from 'jsonwebtoken'
import { type Server, createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { HOST_EDGE_ASSERTION_HEADER } from '@clerum/action-context-contracts'
import { producerBudgetMs, runProducerChild } from '../../test/support/producerChild.js'
import { config } from '../config.js'
import { apiErrorHandler } from '../errorHandler.js'
import { createRpcRouter } from '../routes/rpc.js'

const USER = '11111111-1111-4111-8111-111111111111'
const HOST = 'chatllm'

type Answer = { status: number; headers: Record<string, string>; body: string }
type Refusal =
  | 'session_not_live'
  | 'grant_missing'
  | 'host_disabled'
  | 'host_missing'
  | 'invalid_token'
  | 'service_credential'
type Token = 'session' | 'otherSession' | 'rpc'
type Produced = {
  tokens: Record<Token, string>
  access: Record<Refusal, Answer> & { granted: Record<Token, Answer[]> }
  bind: Record<Token, Answer>
  wake: Record<Refusal | 'kubernetes_forbidden' | 'requested' | 'active' | 'rate_limited', Answer>
}
let produced: Produced

beforeAll(async () => {
  const root = resolve(process.cwd(), '..')
  const output = await runProducerChild(
    resolve(root, 'rpc-proxy/node_modules/.bin/tsx'),
    resolve(root, 'control-api/test/fixtures/emitHostWakeAnswersFixture.ts'),
    [JSON.stringify({ userId: USER, hostRef: HOST, grants: 30 })],
    { cwd: root }
  )
  produced = JSON.parse(output) as Produced
}, producerBudgetMs(1))

const networkDown = () =>
  Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
/** An answer control-api's own routes do not write: a proxy between the two, or an older version. */
const foreign = (status: number): Answer => ({ status, headers: {}, body: '{"error":"other"}' })

type Reply = Answer | 'network'
type Check = { token: Token; at: number; answeredAt?: number; granted: boolean; assertion?: string }
type Delivery = { at: number; assertion: string | null; served: boolean }

/** The world outside rpc-proxy, in seconds since the first request. */
let world: {
  healthAt: number
  routeAt: number
  /** How long control-api takes to answer a check. The one at entry takes no time. */
  checkTakes: number
  /** What a check is answered; undefined when it is granted. Decided when it arrives. */
  check: (at: number, token: Token) => Reply | undefined
  wake: (at: number, token: Token) => Reply | undefined
}
/** Nothing is refused before `at`, and everything after it, for one of the tokens or for all. */
const lostAt = (at: number, reason: Refusal = 'grant_missing', whose?: Token) => {
  const lost = (now: number, token: Token) => now >= at && (whose === undefined || whose === token)
  world.check = (now, token) => (lost(now, token) ? produced.access[reason] : undefined)
  world.wake = (now, token) => (lost(now, token) ? produced.wake[reason] : undefined)
}

let start = 0
let entries: Check[]
let checks: Check[]
let wakes: Array<{ at: number; token: Token }>
let deliveries: Delivery[]
let runsRecorded: number
let server: Server
const realFetch = globalThis.fetch
const realUpstreamTimeoutMs = config.upstreamTimeoutMs

const now = () => (Date.now() - start) / 1_000
const served = () => deliveries.filter(delivery => delivery.served)

const toResponse = (reply: Reply): Response => {
  if (reply === 'network') throw networkDown()
  return new Response(reply.body, { status: reply.status, headers: reply.headers })
}

/** Waits `seconds` on the fake clock, unless the caller gives up first. */
const after = (seconds: number, signal: AbortSignal) =>
  new Promise<void>((done, reject) => {
    const timer = setTimeout(done, seconds * 1_000)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason as Error)
    })
  })

async function answer(input: unknown, init: RequestInit = {}): Promise<Response> {
  const url = String(input)
  const headers = new Headers(init.headers)
  const at = now()
  if (!url.startsWith(config.controlApiBaseUrl)) {
    if (url.endsWith('/v1/runtime/health')) {
      if (at < world.healthAt) throw networkDown()
      return Response.json({ status: 'ok' })
    }
    const isServed = at >= world.routeAt
    deliveries.push({ at, assertion: headers.get(HOST_EDGE_ASSERTION_HEADER), served: isServed })
    if (!isServed) throw networkDown()
    return Response.json({ success: true })
  }
  const bearer = headers.get('x-rpc-access-token')
  const token = (Object.keys(produced.tokens) as Token[]).find(t => produced.tokens[t] === bearer)!
  if (url.endsWith('/wake')) {
    wakes.push({ at, token })
    const awake = at >= world.healthAt ? produced.wake.active : produced.wake.requested
    return toResponse(world.wake(at, token) ?? awake)
  }
  const isEntry = !entries.some(entry => entry.token === token && entry.at === at) && at === 0
  if (init.method === 'POST') runsRecorded += 1
  const reply = world.check(at, token)
  const check: Check = { token, at, granted: reply === undefined }
  ;(isEntry ? entries : checks).push(check)
  if (!isEntry && world.checkTakes > 0) await after(world.checkTakes, init.signal!)
  check.answeredAt = now()
  if (reply !== undefined) return toResponse(reply)
  const granted =
    init.method === 'POST'
      ? produced.bind[token]
      : produced.access.granted[token][entries.length + checks.length]!
  check.assertion = (JSON.parse(granted.body) as { edgeAssertion: string }).edgeAssertion
  return toResponse(granted)
}

beforeEach(async () => {
  const app = express()
  app.use(createRpcRouter())
  app.use(apiErrorHandler)
  server = createServer(app)
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  config.upstreamTimeoutMs = 60_000
  globalThis.fetch = answer as typeof fetch
  for (const method of ['info', 'warn', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined)
  }
  reset()
})

/** A quiet world: the Host never comes up and nothing is refused. */
function reset(): void {
  vi.useRealTimers()
  world = {
    healthAt: Infinity,
    routeAt: Infinity,
    checkTakes: 0,
    check: () => undefined,
    wake: () => undefined,
  }
  entries = []
  checks = []
  wakes = []
  deliveries = []
  runsRecorded = 0
  // The tokens are as young as they can be. Sockets keep the real clock.
  start = (jwt.decode(produced.tokens.session) as { iat: number }).iat * 1_000
  vi.useFakeTimers({ now: start, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms)
    return controller.signal
  })
}

afterEach(async () => {
  // A test that failed may leave a wait open in the coordinator, which is one for all.
  await vi.advanceTimersByTimeAsync(60_000)
  vi.useRealTimers()
  vi.restoreAllMocks()
  globalThis.fetch = realFetch
  config.upstreamTimeoutMs = realUpstreamTimeoutMs
  server.closeAllConnections()
  await new Promise(done => server.close(done))
})

const ROUTES = {
  messages: { method: 'POST', path: 'messages', body: { content: 'hi', threadId: 'chat-1' } },
  approvals: { method: 'POST', path: 'approvals/approve', body: { requestId: 'req-1' } },
  deny: { method: 'POST', path: 'approvals/deny', body: { requestId: 'req-1' } },
  model: { method: 'POST', path: 'model', body: { chatId: 'chat-1', model: 'model-1' } },
  mode: { method: 'PATCH', path: 'sessions/agent/chat-1/approval-mode', body: { mode: 'auto' } },
  sessions: { method: 'GET', path: 'sessions' },
  transcript: { method: 'GET', path: 'sessions/agent/chat-1/messages' },
  breakdown: { method: 'GET', path: 'sessions/agent/chat-1/context-breakdown' },
  models: { method: 'GET', path: 'models' },
  artifacts: { method: 'GET', path: 'artifacts' },
  download: { method: 'GET', path: 'artifacts/file.txt/download' },
  // These two answer 404 where the others answer 403.
  result: { method: 'GET', path: 'tasks/task-1/result' },
  cancel: { method: 'POST', path: 'tasks/task-1/cancel', body: {} },
  // These do not wait for the Host.
  rename: { method: 'PATCH', path: 'sessions/agent/chat-1/name', body: { title: 'New' } },
  activity: { method: 'GET', path: 'activity' },
  status: { method: 'GET', path: 'status' },
  health: { method: 'GET', path: 'health' },
} as const
type RouteName = keyof typeof ROUTES
const NOT_WAITING: readonly RouteName[] = ['rename', 'activity', 'status', 'health']
const WAITING = (Object.keys(ROUTES) as RouteName[]).filter(name => !NOT_WAITING.includes(name))
const BOTH = ['messages', 'approvals'] as const

type Outcome = { status: number; body: unknown; at: number }
type Pending = { outcome?: Outcome; leave?: () => void }

function send(route: RouteName, token: Token = 'session', query = '?wake=true'): Pending {
  const { method, path, ...rest } = ROUTES[route]
  const pending: Pending = {}
  const call = httpRequest(
    {
      host: '127.0.0.1',
      port: (server.address() as AddressInfo).port,
      method,
      path: `/rpc/hosts/${HOST}/${path}${query}`,
      headers: {
        authorization: `Bearer ${produced.tokens[token]}`,
        'content-type': 'application/json',
      },
    },
    response => {
      let text = ''
      response.on('data', chunk => (text += String(chunk)))
      response.on('end', () => {
        const body = text ? (JSON.parse(text) as unknown) : undefined
        // Whole seconds: the clock may move a little before the socket delivers.
        const at = Math.floor(now())
        pending.outcome = { status: response.statusCode!, body, at }
      })
    }
  )
  // A client that leaves is not an error of the test.
  call.on('error', () => undefined)
  pending.leave = () => call.destroy()
  call.end('body' in rest ? JSON.stringify(rest.body) : undefined)
  return pending
}

/** Lets the sockets and the promises settle without moving the clock. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 12; turn += 1) await new Promise<void>(done => setImmediate(done))
}

/** Moves the clock until every request has its answer. */
async function finish(...all: Pending[]): Promise<Outcome[]> {
  // The first forward of each has to fail before the clock moves.
  const hasBegun = () =>
    deliveries.length + all.filter(pending => pending.outcome).length >= all.length
  const giveUpAt = performance.now() + 5_000
  while (!hasBegun() && performance.now() < giveUpAt) await settle()
  await settle()
  while (all.some(pending => !pending.outcome)) {
    if (now() > 60) throw new Error('a request was still held after 60 s')
    await vi.advanceTimersByTimeAsync(250)
    await settle()
  }
  return all.map(pending => pending.outcome!)
}
const run = async (...args: Parameters<typeof send>) => (await finish(send(...args)))[0]!

const WAKING = { status: 503, body: expect.objectContaining({ code: 'host_waking' }) as unknown }
const DELIVERED = { status: 200, body: { success: true } }
const NO_HOST = { status: 502, body: { error: 'Upstream host unavailable' } }
const answerOf = ({ status, body }: Outcome) => ({ status, body })

/** What the route answers when its first resolve gets the refusal. */
async function answerAtEntry(route: RouteName, reply: Reply, token: Token = 'session') {
  world.check = () => reply
  const outcome = answerOf(await run(route, token))
  expect(deliveries).toEqual([])
  reset()
  return outcome
}

const VERDICTS = {
  session_not_live: { status: 401, code: 'session_not_live' },
  grant_missing: { status: 403, code: 'host_access_revoked' },
  host_disabled: { status: 403, code: 'host_access_denied' },
  host_missing: { status: 403, code: 'host_access_denied' },
} as const
type Verdict = keyof typeof VERDICTS
const VERDICT_NAMES = Object.keys(VERDICTS) as Verdict[]

describe('asking for the wake', () => {
  it.each(WAITING)('%s waits for the Host with the signal and not without it', async route => {
    world.healthAt = world.routeAt = 1
    expect((await run(route)).status).toBe(200)
    expect(wakes).toEqual([{ at: 0, token: 'session' }])
    expect(served()).toHaveLength(1)
    reset()
    expect(answerOf(await run(route, 'session', ''))).toEqual(NO_HOST)
    expect([wakes.length, deliveries.length]).toEqual([0, 1])
  })

  it.each(NOT_WAITING)('%s wakes nothing, not even with the signal', async route => {
    expect((await run(route)).status).toBeGreaterThanOrEqual(500)
    expect([wakes.length, deliveries.length + Number(route === 'health')]).toEqual([0, 1])
  })

  it.each(['?wake=false', '?wake=1', '?wake=TRUE', '?wake=', '?wake=true&wake=true'])(
    '%s is no signal',
    async query => {
      expect(answerOf(await run('models', 'session', query))).toEqual(NO_HOST)
      expect(wakes).toEqual([])
    }
  )

  it('is the scope with an RPC access token, whatever the signal says', async () => {
    world.healthAt = world.routeAt = 1
    expect(answerOf(await run('models', 'rpc', '?wake=false'))).toEqual(DELIVERED)
    expect(wakes).toHaveLength(1)
  })

  it('lets a request without the signal ride the wait of its own session only', async () => {
    world.healthAt = world.routeAt = 1
    const all = [send('sessions'), send('sessions', 'rpc')]
    await settle()
    await settle()
    expect(wakes.map(({ token }) => token).sort()).toEqual(['rpc', 'session'])
    const outcomes = await finish(
      ...all,
      send('models', 'session', ''),
      send('models', 'otherSession', '')
    )
    expect(outcomes.map(answerOf)).toEqual([DELIVERED, DELIVERED, DELIVERED, NO_HOST])
    expect(wakes).toHaveLength(2)
  })
})

describe('a refused wake', () => {
  // One route that answers 403 to a denial and one that answers 404.
  const CASES = (['messages', 'cancel'] as const).flatMap(route =>
    VERDICT_NAMES.map(reason => ({ route, reason }))
  )

  it.each(CASES)('$route: the first, by $reason, answers as the resolve', async c => {
    const expected = await answerAtEntry(c.route, produced.access[c.reason])
    const { status, code } = VERDICTS[c.reason]
    expect(expected.status).toBe(c.route === 'cancel' && status === 403 ? 404 : status)
    if (expected.status !== 404) expect(expected.body).toMatchObject({ code })
    world.wake = () => produced.wake[c.reason]
    const outcome = await run(c.route)
    expect(answerOf(outcome)).toEqual(expected)
    expect(outcome.at).toBe(0)
    expect([wakes.length, deliveries.length]).toEqual([1, 1])
  })

  it.each(CASES)('$route: a later one, by $reason, ends every wait of the session', async c => {
    const expected = await answerAtEntry(c.route, produced.access[c.reason])
    world.healthAt = world.routeAt = 20
    lostAt(1, c.reason)
    const outcomes = await finish(send(c.route), send(c.route), send(c.route))
    for (const outcome of outcomes) {
      expect(answerOf(outcome)).toEqual(expected)
      expect(outcome.at).toBe(15)
    }
    expect(wakes.map(({ at }) => at)).toEqual([0, 15])
    expect(served()).toEqual([])
  })

  it('answers a Host deleted during the wake as one that is not there', async () => {
    const expected = await answerAtEntry('messages', produced.access.host_missing)
    world.wake = () => foreign(404)
    expect(answerOf(await run('messages'))).toEqual(expected)
  })

  it.each(['first', 'later'])('the %s ends the wait of no other session', async when => {
    world.healthAt = world.routeAt = 20
    lostAt(1, 'session_not_live', 'session')
    if (when === 'first') {
      world.wake = (_at, token) =>
        token === 'session' ? produced.wake.session_not_live : undefined
    }
    const [revoked, other, rpc] = await finish(
      send('messages', 'session'),
      send('messages', 'otherSession'),
      send('messages', 'rpc')
    )
    expect(revoked).toMatchObject({ status: 401, at: when === 'first' ? 0 : 15 })
    expect([other, rpc].map(outcome => answerOf(outcome!))).toEqual([DELIVERED, DELIVERED])
  })

  const FAILURES: Array<[string, () => Reply]> = [
    ['a network failure', () => 'network'],
    ['the 401 of the service credential', () => produced.wake.service_credential],
    ['a 403 of the Kubernetes API', () => produced.wake.kubernetes_forbidden],
  ]
  it.each(FAILURES)('the first that ends in %s answers 502 at once', async (_name, reply) => {
    world.wake = reply
    const outcome = await run('messages')
    expect(outcome).toEqual({ ...NO_HOST, at: 0 })
  })

  it('the first with an invalid token answers 401', async () => {
    world.wake = () => produced.wake.invalid_token
    expect(await run('messages')).toEqual({
      status: 401,
      body: { error: 'Unauthorized', code: 'invalid_token' },
      at: 0,
    })
  })

  it.each([
    ...FAILURES,
    ['an invalid token', () => produced.wake.invalid_token],
    ['the rate limit', () => produced.wake.rate_limited],
  ] as typeof FAILURES)('a later one that ends in %s keeps the wait', async (_name, reply) => {
    world.healthAt = world.routeAt = 20
    world.wake = at => (at > 0 ? reply() : undefined)
    expect(await run('messages')).toEqual({ ...DELIVERED, at: 20 })
    expect(wakes.map(({ at }) => at)).toEqual([0, 15])
  })
})

describe('the check before a delivery', () => {
  const lostWhileWaiting = BOTH.flatMap(route =>
    (['session', 'rpc'] as const).flatMap(token =>
      VERDICT_NAMES.filter(reason => token === 'session' || reason !== 'session_not_live').map(
        reason => ({ route, token, reason })
      )
    )
  )
  it.each(lostWhileWaiting)('$route, $token token: $reason during the wait', async c => {
    const expected = await answerAtEntry(c.route, produced.access[c.reason], c.token)
    world.healthAt = world.routeAt = 10
    lostAt(1, c.reason)
    expect(await run(c.route, c.token)).toEqual({ ...expected, at: 10 })
    expect(served()).toEqual([])
    expect(checks).toHaveLength(1)
  })

  it.each(BOTH)('%s: an expired token, a 404 and a 409 end the request too', async route => {
    const denied = {
      error: 'Forbidden: user cannot access this host',
      code: 'host_access_denied',
    }
    const invalid = { error: 'Unauthorized', code: 'invalid_token' }
    for (const [reply, status, body] of [
      [produced.access.invalid_token, 401, invalid],
      [foreign(404), 403, denied],
      [foreign(409), 409, { error: 'Direct run attribution conflict' }],
    ] as const) {
      world.healthAt = world.routeAt = 10
      world.check = at => (at > 0 ? reply : undefined)
      expect(await run(route)).toEqual({ status, body, at: 10 })
      expect(served()).toEqual([])
      reset()
    }
  })

  it.each(BOTH)('%s: delivers once, with the new assertion and one record of the run', async r => {
    world.healthAt = world.routeAt = 10
    expect(await run(r)).toEqual({ ...DELIVERED, at: 10 })
    expect(checks).toHaveLength(1)
    expect(served().map(({ assertion }) => assertion)).toEqual([checks[0]!.assertion])
    expect(checks[0]!.assertion).not.toBe(entries[0]!.assertion)
    expect(runsRecorded).toBe(r === 'messages' ? 1 : 0)
  })

  it('is not repeated when the Host is up at once', async () => {
    world.healthAt = 0
    world.routeAt = 0.1
    expect((await run('messages')).status).toBe(200)
    expect(checks).toEqual([])
  })

  it('holds for 5 s', async () => {
    world.healthAt = 10
    world.routeAt = 18
    lostAt(11)
    const outcome = await run('messages')
    expect(outcome).toMatchObject({ status: 403, body: { code: 'host_access_revoked' } })
    expect(checks.map(({ at, granted }) => [Math.floor(at), granted])).toEqual([
      [10, true],
      [15, false],
    ])
    // Witness: it was trying meanwhile.
    expect(deliveries.length).toBeGreaterThan(4)
    expect(served()).toEqual([])
  })

  it('is given up after 8 s, whatever the upstream timeout', async () => {
    world.healthAt = world.routeAt = 10
    world.checkTakes = 18
    lostAt(11)
    expect(await run('messages')).toEqual({ ...WAKING, at: 48 })
    // Witness: the one that would have been granted, and the next ones 8 + 2 s later.
    expect(checks.map(({ at }) => at)).toEqual([10, 20, 30, 40])
    expect(checks[0]!.granted).toBe(true)
    expect(served()).toEqual([])
  })

  it('is given up after 8 s with the access intact too', async () => {
    world.healthAt = world.routeAt = 10
    world.checkTakes = 25
    expect(await run('messages')).toEqual({ ...WAKING, at: 48 })
    expect(served()).toEqual([])
  })

  it.each(BOTH)('%s: never outlives the deadline of the request', async route => {
    world.healthAt = world.routeAt = 45
    world.checkTakes = 7
    expect(await run(route)).toEqual({ ...WAKING, at: 48 })
    expect(checks.map(({ at }) => at)).toEqual([45])
    expect(served()).toEqual([])
  })

  it.each(BOTH)('%s: delivers nothing that could not end before the deadline', async route => {
    world.healthAt = world.routeAt = 45
    // Its answer leaves half a second.
    world.checkTakes = 2.5
    expect(answerOf(await run(route))).toEqual(WAKING)
    expect(checks.map(({ granted, answeredAt }) => [granted, answeredAt])).toEqual([[true, 47.5]])
    expect(served()).toEqual([])
  })

  /** The world starts when `token` has `seconds` left, and control-api refuses it after them. */
  const endsIn = (token: Token, seconds: number) => {
    const { exp } = jwt.decode(produced.tokens[token]) as { exp: number }
    start = (exp - seconds) * 1_000
    vi.setSystemTime(start)
    world.check = at => (at >= seconds ? produced.access.invalid_token : undefined)
  }
  const EXPIRED = { status: 401, body: { error: 'Unauthorized', code: 'invalid_token' } }

  it.each(['session', 'rpc'] as const)('%s token: says that it expired', async token => {
    endsIn(token, 14)
    world.healthAt = 2
    expect(await run('sessions', token)).toEqual({ ...EXPIRED, at: 14 })
    // Witness: it was trying until then.
    expect(deliveries.at(-1)!.at).toBeGreaterThan(12)
    expect(deliveries.at(-1)!.at).toBeLessThan(14)
    // Only the last 2 s of the token are asked about more often.
    const early = checks.filter(({ at }) => at < 12)
    expect(early.length).toBeGreaterThan(0)
    early.slice(1).forEach((check, i) => {
      expect(check.at - early[i]!.answeredAt!).toBeGreaterThan(5)
    })
    expect(checks.length).toBeLessThanOrEqual(early.length + 4)
  })

  it('does not deliver with an answer that the token did not outlive', async () => {
    endsIn('session', 14)
    world.healthAt = world.routeAt = 10
    world.checkTakes = 5
    expect(await run('messages')).toEqual({ ...EXPIRED, at: 15 })
    expect(checks.map(({ granted }) => granted)).toEqual([true])
    expect(served()).toEqual([])
  })

  it.each([
    ['between two checks', 0],
    ['during one', 1],
  ])('asks no more once the client leaves %s', async (_when, checkTakes) => {
    world.healthAt = world.routeAt = 6
    world.checkTakes = checkTakes
    world.check = at => (at > 0 ? 'network' : undefined)
    const pending = send('messages')
    while (deliveries.length === 0) await settle()
    while (checks.length < 2) {
      await vi.advanceTimersByTimeAsync(250)
      await settle()
    }
    expect(checks[1]!.answeredAt === undefined).toBe(checkTakes > 0)
    pending.leave!()
    await settle()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(checks).toHaveLength(2)
    expect(served()).toEqual([])
  })

  it('still delivers the message of a client that left while the Host woke', async () => {
    world.healthAt = world.routeAt = 6
    const pending = send('messages')
    while (deliveries.length === 0) await settle()
    pending.leave!()
    await settle()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(served()).toHaveLength(1)
  })

  it('sees an access lost between two late retries', async () => {
    world.healthAt = 28
    world.routeAt = 40
    lostAt(30)
    const outcome = await run('messages')
    expect(outcome.status).toBe(403)
    expect(checks.map(({ granted }) => granted)).toEqual([true, false])
    expect(served()).toEqual([])
  })

  it('asks at most once every 5 s through a long wait', async () => {
    world.healthAt = 2
    world.routeAt = 42
    expect((await run('messages')).status).toBe(200)
    // Witness: a delivery about every second.
    expect(deliveries.length).toBeGreaterThan(35)
    expect(checks.length).toBeGreaterThan(5)
    checks.slice(1).forEach((check, i) => {
      expect(check.at - checks[i]!.answeredAt!).toBeGreaterThan(5)
    })
  })

  it.each(BOTH)('%s: delivers with a control-api that always takes 6 s', async route => {
    world.checkTakes = 6
    world.healthAt = 10
    // A message is retried: the answer that arrived at 16 still covers it.
    world.routeAt = route === 'messages' ? 16.5 : 10
    const outcome = await run(route)
    expect(answerOf(outcome)).toEqual(DELIVERED)
    expect(outcome.at).toBe(16)
    expect(checks).toHaveLength(1)
    expect(served()).toHaveLength(1)
  })

  const FAILURES: Array<[string, () => Reply]> = [
    ['the network', () => 'network'],
    ['a 429', () => foreign(429)],
    ['a 503', () => foreign(503)],
    ['the service credential', () => produced.access.service_credential],
  ]
  it.each(BOTH.flatMap(route => FAILURES.map(([name, reply]) => ({ route, name, reply }))))(
    '$route: a failure by $name is no verdict, and delivers when it passes',
    async ({ route, reply }) => {
      world.healthAt = world.routeAt = 10
      world.check = at => (at > 0 && at < 13 ? reply() : undefined)
      expect(await run(route)).toEqual({ ...DELIVERED, at: 14 })
      expect(checks.map(({ at }) => at)).toEqual([10, 12, 14])
      expect(deliveries.map(({ at }) => at)).toEqual([0, 14])
      expect(deliveries[1]!.assertion).toBe(checks[2]!.assertion)
    }
  )

  it('asks at most once every 2 s while control-api is down', async () => {
    world.healthAt = world.routeAt = 6
    world.check = at => (at > 0 && at < 40 ? 'network' : undefined)
    expect(await run('messages')).toEqual({ ...DELIVERED, at: 40 })
    expect(checks.length).toBeGreaterThan(15)
    checks.slice(1).forEach((check, i) => {
      expect(check.at - checks[i]!.at).toBeGreaterThanOrEqual(2)
    })
  })

  it('answers that the Host is waking when control-api never recovers', async () => {
    world.healthAt = world.routeAt = 6
    world.check = at => (at > 0 ? 'network' : undefined)
    expect(await run('messages')).toEqual({ ...WAKING, at: 48 })
    expect(served()).toEqual([])
  })
})

describe('any wait', () => {
  it('ends in time, and reaches the Host at most once and only with a fresh check', async () => {
    const reached = { delivered: 0, refused: 0, waking: 0, lostWhileRetrying: 0 }
    // Host up, then its route; then the loss, near what it can race with.
    const story = fc
      .record({
        route: fc.constantFrom(...BOTH),
        token: fc.constantFrom('session' as const, 'rpc' as const),
        healthAt: fc.integer({ min: 0, max: 46 }),
        routeLag: fc.constantFrom(0, 0, 3, 8, 14),
        checkTakes: fc.constantFrom(0, 0, 1, 6, 7.75, 9),
        outage: fc.option(fc.integer({ min: 1, max: 12 }), { nil: 0 }),
        lossLag: fc.option(fc.integer({ min: -6, max: 14 }), { nil: Infinity }),
        reason: fc.constantFrom('grant_missing' as const, 'host_disabled' as const),
      })
      .map(s => ({ ...s, lossAt: Math.max(0.25, s.healthAt + s.lossLag) }))
    await fc.assert(
      fc.asyncProperty(story, async s => {
        reset()
        world.healthAt = s.healthAt
        world.routeAt = Math.max(0.1, s.healthAt + s.routeLag)
        world.checkTakes = s.checkTakes
        lostAt(s.lossAt, s.reason)
        const verdict = world.check
        const isOut = (at: number) => at > 0 && at >= s.healthAt && at < s.healthAt + s.outage
        world.check = (at, token) => (isOut(at) ? 'network' : verdict(at, token))

        const outcome = await run(s.route, s.token)

        expect(outcome.at).toBeLessThanOrEqual(48)
        expect(served().length).toBe(outcome.status === 200 ? 1 : 0)
        const answered = [...entries, ...checks].filter(check => check.answeredAt !== undefined)
        for (const { at } of deliveries.slice(1)) {
          const last = answered.filter(check => check.granted && check.answeredAt! <= at).at(-1)!
          expect(at - last.answeredAt!).toBeLessThanOrEqual(5)
          expect(at - last.at).toBeLessThanOrEqual(13)
          expect(at).toBeLessThan(48)
        }
        if (outcome.status === 403) expect(outcome.at).toBeGreaterThanOrEqual(Math.floor(s.lossAt))
        else if (outcome.status !== 200) expect(answerOf(outcome)).toEqual(WAKING)
        // Nothing in the way: a message gets there.
        const isClear = s.lossAt === Infinity && s.checkTakes <= 6 && s.route === 'messages'
        if (isClear && world.routeAt + s.outage <= 20) expect(outcome.status).toBe(200)

        if (outcome.status === 200) reached.delivered += 1
        else if (outcome.status === 403) reached.refused += 1
        else reached.waking += 1
        if (outcome.status === 403 && deliveries.length > 1) reached.lostWhileRetrying += 1
      }),
      { numRuns: 150 }
    )
    for (const [kind, count] of Object.entries(reached)) {
      expect(count, kind).toBeGreaterThan(0)
    }
  }, 180_000)
})
