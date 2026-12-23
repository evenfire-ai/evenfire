import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createTeamsThreadAuthorReader } from '../src/services/teamsThreadAuthor.js'

const logLines = vi.hoisted(() => [] as Array<{ level: string; fields: unknown; message: unknown }>)

vi.mock('../src/observability/logger.js', () => {
  const write = (level: string) => (fields: unknown, message: unknown) => {
    logLines.push({ level, fields, message })
  }
  return {
    rootLogger: {
      child: () => ({
        debug: write('debug'),
        info: write('info'),
        warn: write('warn'),
        error: write('error'),
        trace: write('trace'),
        fatal: write('fatal'),
      }),
    },
  }
})

const APP_ID = 'abcdef22-2222-4222-8222-222222222222'
const TENANT = '11111111-1111-4111-8111-111111111111'
const PASSWORD = 'fixture-teams-app-password'
const PERSON_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const MESSAGE_TEXT = 'fixture message text'
const CHANNEL_REF = 'channels/teams-fixture'
const HOUR_MS = 60 * 60 * 1000

const THREAD = {
  channelRef: CHANNEL_REF,
  teamGroupId: '44444444-4444-4444-8444-444444444444',
  channelId: '19:channel/fixture@thread.tacv2',
  rootId: '1700000000001',
}

const TOKEN_URL = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`
const MESSAGE_URL =
  'https://graph.microsoft.com/v1.0/teams/44444444-4444-4444-8444-444444444444' +
  '/channels/19%3Achannel%2Ffixture%40thread.tacv2/messages/1700000000001'

type Answer = Response | Error | (() => Response | Promise<Response>)
type Call = { url: string; init: RequestInit }

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** A Graph chatMessage with the fields the API returns for its author. */
function message(from: unknown) {
  return {
    id: THREAD.rootId,
    messageType: from === null ? 'systemEventMessage' : 'message',
    from,
    body: { contentType: 'html', content: MESSAGE_TEXT },
  }
}

const postedByApp = (id: string) =>
  message({
    application: { id, displayName: 'Fixture app', applicationIdentityType: 'bot' },
    device: null,
    user: null,
  })

const postedByPerson = message({
  application: null,
  device: null,
  user: { id: PERSON_ID, displayName: 'Fixture person', userIdentityType: 'aadUser' },
})

async function settle(answer: Answer): Promise<Response> {
  if (answer instanceof Error) throw answer
  return typeof answer === 'function' ? answer() : answer.clone()
}

let tokenCalls: Call[]
let messageCalls: Call[]
let nextToken: (call: Call, n: number) => Answer
let nextMessage: (call: Call, n: number) => Answer

/** The nth token request gets `fixture-token-<n>`, valid for an hour. */
const hourToken = (_call: Call, n: number) =>
  json(200, { token_type: 'Bearer', expires_in: 3600, access_token: `fixture-token-${n}` })

function sentToken(call: Call): string {
  return new Headers(call.init.headers).get('authorization')?.split(' ')[1] ?? ''
}

function tokenBody(call: Call): URLSearchParams {
  return call.init.body as URLSearchParams
}

function query(overrides: Partial<Record<string, string | number>> = {}) {
  return {
    ...THREAD,
    appId: APP_ID,
    tenantId: TENANT,
    appPassword: PASSWORD,
    deadlineAt: Date.now() + 3500,
    ...overrides,
  } as Parameters<ReturnType<typeof createTeamsThreadAuthorReader>['readTeamsThreadAuthor']>[0]
}

beforeEach(() => {
  logLines.length = 0
  tokenCalls = []
  messageCalls = []
  nextToken = hourToken
  nextMessage = () => json(200, postedByPerson)
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const call = { url: String(input), init }
    if (new URL(call.url).hostname === 'login.microsoftonline.com') {
      tokenCalls.push(call)
      return settle(nextToken(call, tokenCalls.length))
    }
    messageCalls.push(call)
    return settle(nextMessage(call, messageCalls.length))
  })
})

afterEach(() => {
  // No case may write a secret, a message body or a person's id to the log.
  const written = JSON.stringify(logLines)
  for (const secret of [PASSWORD, 'fixture-token', MESSAGE_TEXT, PERSON_ID, 'Fixture person']) {
    expect(written).not.toContain(secret)
  }
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('author of a thread', () => {
  it('answers this_bot for a message of the channel app, with one token request and one read', async () => {
    nextMessage = () => json(200, postedByApp(APP_ID.toUpperCase()))
    const reader = createTeamsThreadAuthorReader()

    expect(await reader.readTeamsThreadAuthor(query())).toEqual({ ok: true, author: 'this_bot' })

    expect(tokenCalls.map(c => c.url)).toEqual([TOKEN_URL])
    expect(Object.fromEntries(tokenBody(tokenCalls[0]!))).toEqual({
      client_id: APP_ID,
      client_secret: PASSWORD,
      grant_type: 'client_credentials',
      scope: 'https://graph.microsoft.com/.default',
    })
    expect(messageCalls.map(c => [c.init.method, c.url])).toEqual([['GET', MESSAGE_URL]])
    expect(sentToken(messageCalls[0]!)).toBe('fixture-token-1')
    expect(reader.isRememberedAsNotOurs(THREAD)).toBe(false)
    expect(logLines).toEqual([])
  })

  it.each([
    ['a person', json(200, postedByPerson)],
    ['a system message', json(200, message(null))],
    ['another app', json(200, postedByApp('99999999-9999-4999-8999-999999999999'))],
    ['a message Graph does not find', json(404, { error: { code: 'NotFound' } })],
  ])('answers not_this_bot for %s and remembers the thread for 24 hours', async (_name, answer) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] })
    nextMessage = () => answer
    const reader = createTeamsThreadAuthorReader()
    expect(reader.isRememberedAsNotOurs(THREAD)).toBe(false)

    expect(await reader.readTeamsThreadAuthor(query())).toEqual({
      ok: true,
      author: 'not_this_bot',
    })

    expect(messageCalls).toHaveLength(1)
    vi.advanceTimersByTime(24 * HOUR_MS - 1)
    expect(reader.isRememberedAsNotOurs(THREAD)).toBe(true)
    vi.advanceTimersByTime(1)
    expect(reader.isRememberedAsNotOurs(THREAD)).toBe(false)
  })

  it('remembers one thread of one communication channel, in one reader', async () => {
    const reader = createTeamsThreadAuthorReader()
    await reader.readTeamsThreadAuthor(query())

    expect(reader.isRememberedAsNotOurs(THREAD)).toBe(true)
    expect(reader.isRememberedAsNotOurs({ ...THREAD, rootId: '1700000000002' })).toBe(false)
    expect(reader.isRememberedAsNotOurs({ ...THREAD, channelId: '19:other@thread.tacv2' })).toBe(
      false
    )
    expect(reader.isRememberedAsNotOurs({ ...THREAD, channelRef: 'channels/other' })).toBe(false)
    expect(createTeamsThreadAuthorReader().isRememberedAsNotOurs(THREAD)).toBe(false)
  })

  it('keeps 5000 threads and forgets the oldest first', async () => {
    const reader = createTeamsThreadAuthorReader()
    const root = (n: number) => ({ ...THREAD, rootId: `root-${n}` })
    for (let n = 1; n <= 5000; n += 1) {
      await reader.readTeamsThreadAuthor(query({ rootId: `root-${n}` }))
    }
    expect(reader.isRememberedAsNotOurs(root(1))).toBe(true)

    await reader.readTeamsThreadAuthor(query({ rootId: 'root-5001' }))

    expect(reader.isRememberedAsNotOurs(root(1))).toBe(false)
    expect(reader.isRememberedAsNotOurs(root(2))).toBe(true)
    expect(reader.isRememberedAsNotOurs(root(5001))).toBe(true)
  })

  it('a thread that is remembered again is no longer the oldest', async () => {
    const reader = createTeamsThreadAuthorReader()
    const root = (n: number) => ({ ...THREAD, rootId: `root-${n}` })
    for (let n = 1; n <= 4999; n += 1) {
      await reader.readTeamsThreadAuthor(query({ rootId: `root-${n}` }))
    }
    // Before the memory is full: storing in a full one drops the oldest thread first.
    await reader.readTeamsThreadAuthor(query({ rootId: 'root-1' }))

    await reader.readTeamsThreadAuthor(query({ rootId: 'root-5000' }))
    await reader.readTeamsThreadAuthor(query({ rootId: 'root-5001' }))

    expect(reader.isRememberedAsNotOurs(root(1))).toBe(true)
    expect(reader.isRememberedAsNotOurs(root(2))).toBe(false)
    expect(reader.isRememberedAsNotOurs(root(3))).toBe(true)
  })

  it('answers unreadable on a 403, logs the channel ref once per read and remembers nothing', async () => {
    nextMessage = () => json(403, { error: { code: 'Forbidden', message: MESSAGE_TEXT } })
    const reader = createTeamsThreadAuthorReader()

    for (let n = 1; n <= 2; n += 1) {
      expect(await reader.readTeamsThreadAuthor(query())).toEqual({
        ok: true,
        author: 'unreadable',
      })
      expect(messageCalls).toHaveLength(n)
      expect(logLines).toHaveLength(n)
    }
    expect(logLines[0]).toMatchObject({
      level: 'warn',
      fields: { communicationChannelRef: CHANNEL_REF },
    })
    expect(reader.isRememberedAsNotOurs(THREAD)).toBe(false)
  })
})

describe('failed read', () => {
  const networkError = new TypeError('fetch failed')
  const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  const brokenBody = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(networkError)
        },
      })
    )

  it.each<[string, Answer, string]>([
    ['a 400', json(400, {}), 'graph_http_400'],
    ['a 401', json(401, {}), 'graph_http_401'],
    ['a 429', json(429, {}), 'graph_http_429'],
    ['a 500', json(500, {}), 'graph_http_500'],
    ['a 503 without a body', new Response(null, { status: 503 }), 'graph_http_503'],
    ['a network error', networkError, 'graph_network_error'],
    ['a timeout', timeout, 'graph_timeout'],
    ['a body that breaks off', brokenBody, 'graph_network_error'],
    ['a body that is not JSON', new Response('<html></html>'), 'graph_invalid_body'],
    ['an empty body', new Response(null, { status: 200 }), 'graph_invalid_body'],
    ['a body that is a list', json(200, [postedByPerson]), 'graph_invalid_body'],
    ['a body without an author field', json(200, { id: THREAD.rootId }), 'graph_invalid_body'],
    [
      'a body over 1 MiB',
      json(200, { ...postedByPerson, padding: 'x'.repeat(1024 * 1024) }),
      'graph_invalid_body',
    ],
  ])('fails on %s, logs it and reads again the next time', async (_name, answer, error) => {
    nextMessage = (_call, n) => (n === 1 ? answer : json(200, postedByApp(APP_ID)))
    const reader = createTeamsThreadAuthorReader()

    expect(await reader.readTeamsThreadAuthor(query())).toEqual({ ok: false, error })

    expect(messageCalls).toHaveLength(1)
    expect(reader.isRememberedAsNotOurs(THREAD)).toBe(false)
    expect(logLines).toHaveLength(1)
    expect(logLines[0]).toMatchObject({
      level: 'warn',
      fields: { communicationChannelRef: CHANNEL_REF, error },
    })
    expect(await reader.readTeamsThreadAuthor(query())).toEqual({ ok: true, author: 'this_bot' })
  })

  // The next two tests give each answer as a function: `settle` clones an answer
  // given as a Response, and a cancel on a clone does not reach the source stream.
  it.each([
    [404, { ok: true, author: 'not_this_bot' }],
    [403, { ok: true, author: 'unreadable' }],
    [401, { ok: false, error: 'graph_http_401' }],
    [500, { ok: false, error: 'graph_http_500' }],
  ])('cancels the unread body of a %i answer', async (status, verdict) => {
    const cancel = vi.fn()
    const stream = new ReadableStream({ cancel })
    nextMessage = () => () => new Response(stream, { status })

    expect(await createTeamsThreadAuthorReader().readTeamsThreadAuthor(query())).toEqual(verdict)

    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1))
  })

  it('cancels the rest of a body over 1 MiB', async () => {
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024 + 1))
      },
      cancel,
    })
    nextMessage = () => () => new Response(stream, { status: 200 })

    expect(await createTeamsThreadAuthorReader().readTeamsThreadAuthor(query())).toEqual({
      ok: false,
      error: 'graph_invalid_body',
    })

    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1))
  })

  it('reads a message of several hundred kilobytes', async () => {
    nextMessage = () => json(200, { ...postedByApp(APP_ID), attachments: 'x'.repeat(700 * 1024) })
    expect(await createTeamsThreadAuthorReader().readTeamsThreadAuthor(query())).toEqual({
      ok: true,
      author: 'this_bot',
    })
  })

  it.each<[string, Answer, string]>([
    ['refused', json(401, { error: 'invalid_client' }), 'graph_token_exchange_failed'],
    ['answered without a token', json(200, { expires_in: 3600 }), 'graph_token_exchange_failed'],
    ['lost to a network error', networkError, 'graph_token_network_error'],
    ['timed out', timeout, 'graph_timeout'],
  ])('fails without a read when the token request is %s', async (_name, answer, error) => {
    nextToken = (call, n) => (n === 1 ? answer : hourToken(call, n))
    const reader = createTeamsThreadAuthorReader()

    expect(await reader.readTeamsThreadAuthor(query())).toEqual({ ok: false, error })

    expect(tokenCalls).toHaveLength(1)
    expect(messageCalls).toHaveLength(0)
    expect(reader.isRememberedAsNotOurs(THREAD)).toBe(false)
    expect(logLines).toHaveLength(1)
    await reader.readTeamsThreadAuthor(query())
    expect(messageCalls).toHaveLength(1)
  })
})

describe('deadline', () => {
  it('makes no call when the deadline is already spent', async () => {
    const reader = createTeamsThreadAuthorReader()
    expect(await reader.readTeamsThreadAuthor(query({ deadlineAt: Date.now() }))).toEqual({
      ok: false,
      error: 'graph_timeout',
    })
    expect(tokenCalls).toHaveLength(0)
    expect(messageCalls).toHaveLength(0)

    await reader.readTeamsThreadAuthor(query())
    expect([tokenCalls.length, messageCalls.length]).toEqual([1, 1])
  })

  it('makes no read when the deadline is spent and the token is cached', async () => {
    const reader = createTeamsThreadAuthorReader()
    await reader.readTeamsThreadAuthor(query())
    expect(await reader.readTeamsThreadAuthor(query({ deadlineAt: Date.now() - 1 }))).toEqual({
      ok: false,
      error: 'graph_timeout',
    })
    expect([tokenCalls.length, messageCalls.length]).toEqual([1, 1])
  })

  it('gives the token request and the read the time left, and skips a read with none left', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] })
    const timeouts = vi.spyOn(AbortSignal, 'timeout')
    let tokenTakesMs = 1200
    nextToken = (call, n) => {
      vi.advanceTimersByTime(tokenTakesMs)
      return hourToken(call, n)
    }
    try {
      await createTeamsThreadAuthorReader().readTeamsThreadAuthor(query())
      expect(timeouts.mock.calls).toEqual([[3500], [2300]])
      expect(messageCalls).toHaveLength(1)

      tokenTakesMs = 3500
      expect(await createTeamsThreadAuthorReader().readTeamsThreadAuthor(query())).toEqual({
        ok: false,
        error: 'graph_timeout',
      })
      expect([tokenCalls.length, messageCalls.length]).toEqual([2, 1])
    } finally {
      timeouts.mockRestore()
    }
  })
})

describe('against an HTTP server', () => {
  let server: Server
  let paths: string[]
  let respond: Parameters<typeof createServer>[1]

  beforeEach(async () => {
    paths = []
    server = createServer((req, res) => {
      paths.push(req.url ?? '')
      respond!(req, res)
    })
    await new Promise<void>(resolve => server.listen(0, 'localhost', resolve))
    const base = `http://localhost:${(server.address() as AddressInfo).port}`
    vi.unstubAllGlobals()
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(input)
      if (url.hostname === 'login.microsoftonline.com') return hourToken({ url: '', init }, 1)
      return realFetch(`${base}${url.pathname}`, init)
    })
  })

  afterEach(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })

  it('does not follow a redirect', async () => {
    respond = (req, res) => {
      if (req.url === '/elsewhere') {
        res.end(JSON.stringify(postedByApp(APP_ID)))
        return
      }
      res.writeHead(302, { location: '/elsewhere' }).end()
    }
    expect(await createTeamsThreadAuthorReader().readTeamsThreadAuthor(query())).toEqual({
      ok: false,
      error: 'graph_network_error',
    })
    expect(paths).toEqual([new URL(MESSAGE_URL).pathname])
  })

  it.each([
    ['the headers', false],
    ['the body', true],
  ])('ends at the deadline when %s do not arrive', async (_name, sendHeaders) => {
    respond = (_req, res) => {
      if (sendHeaders) res.writeHead(200).write('{"from":')
    }
    const startedAt = performance.now()
    expect(
      await createTeamsThreadAuthorReader().readTeamsThreadAuthor(
        query({ deadlineAt: Date.now() + 300 })
      )
    ).toEqual({ ok: false, error: 'graph_timeout' })
    expect(performance.now() - startedAt).toBeLessThan(2500)
    expect(paths).toHaveLength(1)
  })
})

describe('app token', () => {
  it('is reused until 60 seconds before it expires', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] })
    const reader = createTeamsThreadAuthorReader()
    await reader.readTeamsThreadAuthor(query())
    vi.advanceTimersByTime(3540 * 1000 - 1)
    await reader.readTeamsThreadAuthor(query())
    expect(messageCalls.map(sentToken)).toEqual(['fixture-token-1', 'fixture-token-1'])

    vi.advanceTimersByTime(1)
    await reader.readTeamsThreadAuthor(query())

    expect(sentToken(messageCalls[2]!)).toBe('fixture-token-2')
    expect(tokenCalls).toHaveLength(2)
  })

  it.each([
    ['missing', undefined],
    ['not a number', 'soon'],
    ['zero', 0],
    ['negative', -3600],
    ['no longer than the margin', 60],
  ])('is used once when its lifetime is %s', async (_name, expiresIn) => {
    nextToken = (_call, n) =>
      json(200, { access_token: `fixture-token-${n}`, expires_in: expiresIn })
    const reader = createTeamsThreadAuthorReader()
    await reader.readTeamsThreadAuthor(query())
    expect(await reader.readTeamsThreadAuthor(query())).toEqual({
      ok: true,
      author: 'not_this_bot',
    })
    expect(messageCalls.map(sentToken)).toEqual(['fixture-token-1', 'fixture-token-2'])
  })

  it('belongs to one app, tenant and password', async () => {
    const reader = createTeamsThreadAuthorReader()
    await reader.readTeamsThreadAuthor(query())
    await reader.readTeamsThreadAuthor(query({ channelRef: 'channels/same-app' }))
    expect(tokenCalls).toHaveLength(1)

    await reader.readTeamsThreadAuthor(query({ appPassword: 'fixture-rotated-password' }))
    await reader.readTeamsThreadAuthor(query({ tenantId: '33333333-3333-4333-8333-333333333333' }))
    await reader.readTeamsThreadAuthor(query({ appId: '99999999-9999-4999-8999-999999999999' }))

    expect(tokenCalls).toHaveLength(4)
    expect(messageCalls.map(sentToken)).toEqual([
      'fixture-token-1',
      'fixture-token-1',
      'fixture-token-2',
      'fixture-token-3',
      'fixture-token-4',
    ])
  })

  it('is kept for 1000 apps, the oldest dropped first', async () => {
    const reader = createTeamsThreadAuthorReader()
    for (let n = 1; n <= 1001; n += 1) {
      await reader.readTeamsThreadAuthor(query({ appId: `app-${n}` }))
    }
    expect(tokenCalls).toHaveLength(1001)
    await reader.readTeamsThreadAuthor(query({ appId: 'app-2' }))
    expect(tokenCalls).toHaveLength(1001)
    await reader.readTeamsThreadAuthor(query({ appId: 'app-1' }))
    expect(tokenCalls).toHaveLength(1002)
  })

  it('is dropped after a 401, so the next read asks for a new one', async () => {
    nextMessage = (call, _n) =>
      sentToken(call) === 'fixture-token-1' ? json(401, {}) : json(200, postedByApp(APP_ID))
    const reader = createTeamsThreadAuthorReader()
    expect(await reader.readTeamsThreadAuthor(query())).toEqual({
      ok: false,
      error: 'graph_http_401',
    })
    expect(await reader.readTeamsThreadAuthor(query())).toEqual({ ok: true, author: 'this_bot' })
    expect(messageCalls.map(sentToken)).toEqual(['fixture-token-1', 'fixture-token-2'])
  })

  it('stays when a late 401 refuses an older token', async () => {
    let answerLate!: (response: Response) => void
    const late = new Promise<Response>(resolve => {
      answerLate = resolve
    })
    nextMessage = (call, n) => {
      if (n === 1) return json(200, postedByPerson)
      if (n === 2) return () => late
      return sentToken(call) === 'fixture-token-1' ? json(401, {}) : json(200, postedByPerson)
    }
    const reader = createTeamsThreadAuthorReader()
    await reader.readTeamsThreadAuthor(query())
    const slow = reader.readTeamsThreadAuthor(query())
    expect(messageCalls).toHaveLength(2)
    expect(await reader.readTeamsThreadAuthor(query())).toMatchObject({ ok: false })
    expect(await reader.readTeamsThreadAuthor(query())).toMatchObject({ ok: true })
    expect(tokenCalls).toHaveLength(2)

    answerLate(json(401, {}))
    expect(await slow).toEqual({ ok: false, error: 'graph_http_401' })
    expect(await reader.readTeamsThreadAuthor(query())).toMatchObject({ ok: true })

    expect(messageCalls.map(sentToken)).toEqual([
      'fixture-token-1',
      'fixture-token-1',
      'fixture-token-1',
      'fixture-token-2',
      'fixture-token-2',
    ])
    expect(tokenCalls).toHaveLength(2)
  })
})
