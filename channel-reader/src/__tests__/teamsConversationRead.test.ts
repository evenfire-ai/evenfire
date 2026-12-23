import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamsAdapter } from '../channels/teams'
import {
  TeamsContextReadError,
  type TeamsConversationEntries,
  type TeamsReadTarget,
} from '../teamsContextTypes'
import type { AdapterCredentials } from '../types'
import {
  type GraphJson,
  TEAMS_GRAPH,
  graphDeletedMessage,
  graphError,
  graphMessage,
  graphPage,
  graphUser,
} from './fixtures/teamsGraph'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const GRAPH = 'https://graph.microsoft.com'
const MIB = 1024 * 1024

interface RecordedRequest {
  url: URL
  /** The bearer token, or null for the login service. */
  token: string | null
  /** What a token request asks for, and for which app. */
  scope: string | null
  clientId: string | null
  startMs: number
  signal: AbortSignal | null | undefined
}

type Answer = Response | Promise<Response>

let requests: RecordedRequest[] = []
let answerGraph: (request: RecordedRequest, index: number) => Answer
let answerLogin: (index: number) => Answer

const graphRequests = (): RecordedRequest[] => requests.filter(r => r.url.origin === GRAPH)
const tokenRequests = (): RecordedRequest[] => requests.filter(r => r.scope !== null)
const paths = (): string[] => graphRequests().map(r => decodeURIComponent(r.url.pathname))
const starts = (): number[] => graphRequests().map(r => r.startMs)
const aborted = (): unknown[] => graphRequests().map(r => r.signal?.aborted)

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status })
const pending = (): Promise<Response> => new Promise(() => undefined)
const after = (ms: number, answer: () => Response): Promise<Response> =>
  new Promise(resolve => setTimeout(() => resolve(answer()), ms))
const freshToken = (index: number): Response =>
  json({ access_token: `fixture-token-${index}`, expires_in: 3600 })

/** Stands for Microsoft. As `fetch` does, it ends on abort and follows redirects unless told not to. */
async function fakeFetch(input: string | URL, init: RequestInit): Promise<Response> {
  const url = new URL(input)
  const isLogin = url.hostname === 'login.microsoftonline.com'
  const body = isLogin ? (init.body as URLSearchParams) : null
  const request: RecordedRequest = {
    url,
    token: new Headers(init.headers).get('authorization')?.replace('Bearer ', '') ?? null,
    scope: body?.get('scope') ?? null,
    clientId: body?.get('client_id') ?? null,
    startMs: performance.now(),
    signal: init.signal,
  }
  const index = (isLogin ? tokenRequests() : graphRequests()).length
  requests.push(request)
  const aborted = new Promise<never>((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
  })
  const answer = isLogin ? answerLogin(index) : answerGraph(request, index)
  const response = await Promise.race([answer, aborted])
  const location = response.headers.get('location')
  if (location && init.redirect !== 'manual') return fakeFetch(location, init)
  return response
}

let conversation = 0
/** The turns outlive a test, so each one reads conversations of its own. */
const newKey = (): string => `19:fixture-${++conversation}@thread.v2`
const chat = (chatId: string): TeamsReadTarget => ({ scope: 'chat', chatId })
const thread = (channelId: string, rootId: string = TEAMS_GRAPH.threadRootId): TeamsReadTarget => ({
  scope: 'thread',
  teamGroupId: TEAMS_GRAPH.teamGroupId,
  channelId,
  rootId,
})

const credentials = (appId: string = TEAMS_GRAPH.appId): AdapterCredentials => ({
  teamsAppId: appId,
  teamsAppPassword: 'fixture-secret',
  teamsTenantId: TEAMS_GRAPH.tenantId,
})

async function connectedAdapter(appId?: string): Promise<TeamsAdapter> {
  const adapter = new TeamsAdapter()
  await adapter.connect(credentials(appId))
  return adapter
}

const begin = (adapter: TeamsAdapter, conversationKey: string) =>
  adapter.beginConversationRead({ conversationKey, serviceUrl: SERVICE_URL })
/** A question that Graph does not list. */
const UNLISTED = '1'
const read = (
  adapter: TeamsAdapter,
  key: string,
  target = chat(key),
  maxEntries = 200,
  questionId = UNLISTED
) => begin(adapter, key).readEntries(target, maxEntries, questionId)

interface Outcome {
  entries?: TeamsConversationEntries
  reason?: string
  detail?: string | null
  endMs: number
}

/** How a read ends. Its failures are always of the read's own class, without ids or text. */
function outcomeOf(result: Promise<TeamsConversationEntries>): Promise<Outcome> {
  return result.then(
    entries => ({ entries, endMs: performance.now() }),
    (error: unknown) => {
      expect(error).toBeInstanceOf(TeamsContextReadError)
      const { reason, detail, message } = error as TeamsContextReadError
      expect(`${message} ${detail}`).toMatch(/^teams conversation read failed [a-z0-9_]+$/)
      return { reason, detail, endMs: performance.now() }
    }
  )
}

/** Moves the clock until every read ended. */
async function finish(...results: Promise<TeamsConversationEntries>[]): Promise<Outcome[]> {
  let outcomes: Outcome[] | undefined
  void Promise.all(results.map(outcomeOf)).then(all => {
    outcomes = all
  })
  for (let step = 0; !outcomes && step < 1000; step += 1) {
    await vi.advanceTimersByTimeAsync(100)
  }
  if (!outcomes) throw new Error('a read did not end')
  return outcomes
}

const person = graphUser(TEAMS_GRAPH.personId, TEAMS_GRAPH.personName)
const message = (id: number): GraphJson & { id: string } =>
  graphMessage(String(1_700_000_000_000 + id), person, '<p>fixture</p>')
const ids = (outcome: Outcome | undefined): number[] | undefined =>
  outcome?.entries?.entries.map(entry => Number(entry.id) - 1_700_000_000_000)
const nextLink = (skip: string): string => `${GRAPH}/v1.0/chats/fixture/messages?$skiptoken=${skip}`

beforeEach(() => {
  vi.useFakeTimers()
  requests = []
  answerGraph = () => json(graphPage([message(1)]))
  answerLogin = freshToken
  vi.stubGlobal('fetch', fakeFetch)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  // No wait of a read outlives it.
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the pages of a conversation', () => {
  it('requests each kind of conversation at its own address, 50 per page', async () => {
    const adapter = await connectedAdapter()
    const channel = newKey()
    const group = newKey()
    const root = graphDeletedMessage(TEAMS_GRAPH.threadRootId, person)
    answerGraph = ({ url }) =>
      url.pathname.endsWith(TEAMS_GRAPH.threadRootId) ? json(root) : json(graphPage([message(5)]))

    const [inThread] = await finish(read(adapter, channel, thread(channel)))
    const teamGroupId = TEAMS_GRAPH.teamGroupId
    const [inChannel] = await finish(
      read(adapter, channel, { scope: 'channel', teamGroupId, channelId: channel })
    )
    const [inChat] = await finish(read(adapter, group))

    const messages = `/v1.0/teams/${teamGroupId}/channels/${channel}/messages`
    expect(paths()).toEqual([
      `${messages}/${TEAMS_GRAPH.threadRootId}`,
      `${messages}/${TEAMS_GRAPH.threadRootId}/replies`,
      messages,
      `/v1.0/chats/${group}/messages`,
    ])
    expect(graphRequests().map(r => Object.fromEntries(r.url.searchParams))).toEqual([
      {},
      { $top: '50' },
      { $top: '50' },
      { $top: '50', $orderby: 'createdDateTime desc' },
    ])
    expect(graphRequests()[1]?.url.href).not.toContain('19:')
    expect(inThread?.entries).toEqual({ root, entries: [message(5)], hasMore: false })
    expect(inChannel?.entries?.root).toBeNull()
    expect(inChat?.entries?.root).toBeNull()
  })

  it('follows short and empty pages, keeps a repeated message once and stops at the limit', async () => {
    const adapter = await connectedAdapter()
    const pages = [
      graphPage([message(9), message(8)], nextLink('a')),
      graphPage([], nextLink('b')),
      graphPage([message(8), message(7), message(6)], nextLink('c')),
      graphPage([message(5)]),
    ]
    answerGraph = (_, index) => json(pages[index])

    const key = newKey()
    const [limited] = await finish(read(adapter, key, chat(key), 3))
    expect(ids(limited)).toEqual([9, 8, 7, 6])
    expect(limited?.entries?.hasMore).toBe(true)
    expect(graphRequests().map(r => r.url.searchParams.get('$skiptoken'))).toEqual([null, 'a', 'b'])

    requests = []
    const [whole] = await finish(read(adapter, newKey()))
    expect(ids(whole)).toEqual([9, 8, 7, 6, 5])
    expect(whole?.entries?.hasMore).toBe(false)
  })

  it.each([
    ['is not listed', UNLISTED, 4],
    ['is listed, so it does not take the place of a message', message(1).id, 5],
  ])('200 messages in full pages, when the question %s', async (_, questionId, expected) => {
    answerGraph = (_request, index) =>
      json(
        graphPage(
          Array.from({ length: 50 }, (_entry, i) => message(index * 50 + i + 1)),
          nextLink(String(index + 1))
        )
      )
    const key = newKey()
    const [outcome] = await finish(read(await connectedAdapter(), key, chat(key), 200, questionId))
    expect(graphRequests()).toHaveLength(expected)
    const others = outcome?.entries?.entries.filter(entry => entry.id !== questionId)
    expect(others?.length).toBeGreaterThanOrEqual(200)
  })
})

describe('refuses an answer it cannot trust', () => {
  it.each([
    ['another host', 'https://graph.example.com/v1.0/chats/x/messages'],
    ['another scheme', 'http://graph.microsoft.com/v1.0/chats/x/messages'],
    ['another port', 'https://graph.microsoft.com:8443/v1.0/chats/x/messages'],
    ['another version', 'https://graph.microsoft.com/beta/chats/x/messages'],
    ['a path that leaves the version', 'https://graph.microsoft.com/v1.0/%2e%2e/beta/chats'],
    ['a user', 'https://fixture@graph.microsoft.com/v1.0/chats/x/messages'],
    ['no address', 'v1.0/chats/x/messages'],
  ])('a next link with %s', async (_, link) => {
    answerGraph = () => json(graphPage([message(1)], link))
    const [outcome] = await finish(read(await connectedAdapter(), newKey()))
    expect(outcome).toMatchObject({ reason: 'teams_unavailable', detail: 'next_link_refused' })
    expect(requests.map(r => r.url.origin)).toEqual(['https://login.microsoftonline.com', GRAPH])
  })

  it.each([
    ['an entry without a digit id', () => json({ value: [{ id: 'abc' }] }), 'message_id_invalid'],
    ['an entry without an id', () => json({ value: [{}] }), 'message_id_invalid'],
    ['an answer that is not a list', () => json({ value: {} }), 'answer_not_a_list'],
    ['an answer that is not JSON', () => new Response('<html>'), 'answer_not_json'],
    [
      'a redirect',
      () => new Response(null, { status: 302, headers: { location: 'https://example.com/' } }),
      'graph_http_302',
    ],
  ])('%s', async (_, answer, detail) => {
    answerGraph = answer
    const [outcome] = await finish(read(await connectedAdapter(), newKey()))
    expect(outcome).toMatchObject({ reason: 'teams_unavailable', detail })
    expect(requests.map(r => r.url.origin)).toEqual(['https://login.microsoftonline.com', GRAPH])
  })

  it('a redirect of the login service, so the app password goes nowhere else', async () => {
    answerLogin = () =>
      new Response(null, { status: 307, headers: { location: 'https://example.com/' } })
    const [outcome] = await finish(read(await connectedAdapter(), newKey()))
    expect(outcome).toMatchObject({ reason: 'teams_unavailable', detail: 'token_http_307' })
    expect(requests.map(r => r.url.origin)).toEqual(['https://login.microsoftonline.com'])
  })

  it('an answer over 8 MiB, without reading the rest', async () => {
    let sent = 0
    answerGraph = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            sent += 1
            if (sent > 64) controller.close()
            else controller.enqueue(new Uint8Array(MIB).fill(32))
          },
        })
      )
    const [outcome] = await finish(read(await connectedAdapter(), newKey()))
    expect(outcome).toMatchObject({ reason: 'teams_unavailable', detail: 'answer_too_large' })
    expect(sent).toBeGreaterThan(8)
    expect(sent).toBeLessThan(12)
  })

  it.each(['', '.', '..', '\ud800'])('the id %j, before any request', async id => {
    const adapter = await connectedAdapter()
    const key = newKey()
    const reader = begin(adapter, key)
    const [refused] = await finish(reader.readEntries(thread(key, id), 200, UNLISTED))
    expect(refused).toMatchObject({ reason: 'teams_unavailable', detail: 'id_refused' })
    expect(requests).toEqual([])
    const [accepted] = await finish(reader.readEntries(chat(key), 200, UNLISTED))
    expect(ids(accepted)).toEqual([1])
  })
})

describe('a failed request', () => {
  const failures: Array<[string, () => Answer, string, string]> = [
    ['403', () => json(graphError('Forbidden'), 403), 'permission_missing', 'graph_http_403'],
    ['429', () => json(graphError('Throttled'), 429), 'rate_limited', 'graph_http_429'],
    ['404', () => json(graphError('NotFound'), 404), 'conversation_not_found', 'graph_http_404'],
    ['400', () => json(graphError('BadRequest'), 400), 'teams_unavailable', 'graph_http_400'],
    ['401', () => json(graphError('Expired'), 401), 'teams_unavailable', 'graph_http_401'],
    ['503', () => json(graphError('Down'), 503), 'teams_unavailable', 'graph_http_503'],
    ['204', () => new Response(null, { status: 204 }), 'teams_unavailable', 'graph_http_204'],
    [
      'a network error',
      () => Promise.reject(new TypeError('fetch failed')),
      'teams_unavailable',
      'network_error',
    ],
    ['no answer', pending, 'teams_unavailable', 'request_timeout'],
  ]

  it.each(failures)('%s of the list, or of the first post', async (_, answer, reason, detail) => {
    const adapter = await connectedAdapter()
    answerGraph = answer
    const [list] = await finish(read(adapter, newKey()))
    const key = newKey()
    const [root] = await finish(read(adapter, key, thread(key)))
    expect(list).toMatchObject({ reason, detail })
    expect(root).toMatchObject({ reason, detail })
    // Neither is repeated, and nothing follows a failed first post.
    expect(graphRequests()).toHaveLength(2)
  })

  it('on a later page fails the whole read', async () => {
    answerGraph = (_, index) =>
      index === 0 ? json(graphPage([message(1)], nextLink('a'))) : json(graphError('Down'), 500)
    const [outcome] = await finish(read(await connectedAdapter(), newKey()))
    expect(outcome).toMatchObject({ reason: 'teams_unavailable', detail: 'graph_http_500' })
    expect(outcome?.entries).toBeUndefined()
    expect(graphRequests()).toHaveLength(2)
  })

  it('ends a request after 15 s and the read after 30 s, pages included', async () => {
    const adapter = await connectedAdapter()
    answerGraph = pending
    const [silent] = await finish(read(adapter, newKey()))
    expect(silent!.endMs - starts()[0]!).toBe(15_000)
    expect(aborted()).toEqual([true])

    requests = []
    const beganMs = performance.now()
    answerGraph = (_, index) => after(9000, () => json(graphPage([message(index)], nextLink('a'))))
    const [slow] = await finish(read(adapter, newKey()))
    expect(slow).toMatchObject({ reason: 'teams_unavailable', detail: 'request_timeout' })
    expect(graphRequests()).toHaveLength(4)
    // Only the request that ran out of time is aborted.
    expect(aborted()).toEqual([false, false, false, true])
    expect(slow!.endMs - beganMs).toBeLessThanOrEqual(30_000)
    // The answer that nobody waits for.
    await vi.advanceTimersByTimeAsync(9000)
  })

  it('of the login service makes no Graph request', async () => {
    const adapter = await connectedAdapter()
    answerLogin = () => json({ error: 'invalid_client' }, 401)
    const [refused] = await finish(read(adapter, newKey()))
    answerLogin = pending
    const [silent] = await finish(read(adapter, newKey()))
    expect(refused).toMatchObject({ reason: 'teams_unavailable', detail: 'token_http_401' })
    expect(silent).toMatchObject({ reason: 'teams_unavailable', detail: 'request_timeout' })
    expect(tokenRequests()).toHaveLength(2)
    expect(graphRequests()).toEqual([])
  })

  it('without credentials nothing is requested', async () => {
    const adapter = new TeamsAdapter()
    const key = newKey()
    const [outcome] = await finish(read(adapter, key))
    expect(outcome).toMatchObject({ reason: 'teams_unavailable', detail: 'credentials_missing' })
    expect(adapter.ownAppId()).toBeNull()
    expect(requests).toEqual([])
    await adapter.connect(credentials('00000000-0000-4000-8000-0000000000BB'))
    expect(adapter.ownAppId()).toBe('00000000-0000-4000-8000-0000000000bb')
    expect(begin(adapter, key).appId).toBe('00000000-0000-4000-8000-0000000000bb')
    expect(ids((await finish(read(adapter, key)))[0])).toEqual([1])
  })
})

describe('a read ends with its connection', () => {
  type Change = (adapter: TeamsAdapter) => Promise<void>
  const changes: Array<[string, Change]> = [
    ['the same credentials', adapter => adapter.connect(credentials())],
    ['other credentials', adapter => adapter.connect(credentials(TEAMS_GRAPH.otherAppId))],
    ['a disconnection', adapter => adapter.disconnect()],
  ]
  // A read of a thread asks for the token, the first post at 1 s and the replies at 2.2 s.
  const moments: Array<[string, number]> = [
    ['the token request', 500],
    ['the first post', 1500],
    ['the pause between requests', 2100],
    ['the replies', 2500],
  ]
  const cases = changes.flatMap(([change, apply]) =>
    moments.map(([moment, atMs]) => [change, moment, apply, atMs] as const)
  )

  it.each(cases)('%s during %s', async (_change, _moment, apply, atMs) => {
    const adapter = await connectedAdapter()
    const key = newKey()
    answerLogin = index => after(1000, () => freshToken(index))
    answerGraph = ({ url }) =>
      after(1000, () =>
        json(url.pathname.endsWith(TEAMS_GRAPH.threadRootId) ? message(0) : graphPage([message(1)]))
      )
    const result = read(adapter, key, thread(key))
    const outcome = outcomeOf(result)
    await vi.advanceTimersByTimeAsync(atMs)
    const before = requests.length
    expect(before).toBeGreaterThan(0)
    await apply(adapter)
    await vi.advanceTimersByTimeAsync(2000)
    expect(await outcome).toMatchObject({
      reason: 'teams_unavailable',
      detail: 'connection_changed',
    })
    expect(requests).toHaveLength(before)

    // The token of the old connection is not used again.
    await adapter.connect(credentials())
    const [next] = await finish(read(adapter, key))
    expect(ids(next)).toEqual([1])
    expect(tokenRequests()).toHaveLength(2)
    expect(graphRequests().at(-1)?.token).toBe('fixture-token-1')
  })

  it('while it waits for its turn, and the turn goes on', async () => {
    const adapter = await connectedAdapter()
    const other = await connectedAdapter(TEAMS_GRAPH.otherAppId)
    const key = newKey()
    answerGraph = () => after(3000, () => json(graphPage([message(1)])))
    const results = [read(other, key), read(adapter, key), read(other, key)]
    const outcomes = finish(...results)
    await vi.advanceTimersByTimeAsync(1000)
    await adapter.connect(credentials())
    const [first, ended, last] = await outcomes
    expect(ids(first)).toEqual([1])
    expect(ended).toMatchObject({ reason: 'teams_unavailable', detail: 'connection_changed' })
    expect(ids(last)).toEqual([1])
    expect(graphRequests()).toHaveLength(2)
  })

  it('asks for a new Graph token after a 401, and keeps the Bot Connector token', async () => {
    const adapter = await connectedAdapter()
    await adapter.verifyCredentials()
    answerGraph = (_, index) =>
      index === 0 ? json(graphError('Expired'), 401) : json(graphPage([message(1)]))
    const [refused] = await finish(read(adapter, newKey()))
    const [accepted] = await finish(read(adapter, newKey()))
    const [again] = await finish(read(adapter, newKey()))
    await adapter.verifyCredentials()
    expect(refused?.detail).toBe('graph_http_401')
    expect([ids(accepted), ids(again)]).toEqual([[1], [1]])
    expect(tokenRequests().map(r => r.scope)).toEqual([
      'https://api.botframework.com/.default',
      'https://graph.microsoft.com/.default',
      'https://graph.microsoft.com/.default',
    ])
    expect(graphRequests().map(r => r.token)).toEqual([
      'fixture-token-1',
      'fixture-token-2',
      'fixture-token-2',
    ])
  })

  it('a late 401 does not drop the token that replaced the refused one', async () => {
    const adapter = await connectedAdapter()
    answerGraph = (_, index) =>
      index < 2
        ? after(index === 0 ? 1000 : 9000, () => json(graphError('Expired'), 401))
        : json(graphPage([message(1)]))
    // Both use the first token; the second is refused after another was asked for.
    const [warm] = [read(adapter, newKey())]
    const early = outcomeOf(warm!)
    await vi.advanceTimersByTimeAsync(500)
    const late = outcomeOf(read(adapter, newKey()))
    await vi.advanceTimersByTimeAsync(1000)
    expect((await early).detail).toBe('graph_http_401')
    expect(ids((await finish(read(adapter, newKey())))[0])).toEqual([1])
    await vi.advanceTimersByTimeAsync(9000)
    expect((await late).detail).toBe('graph_http_401')
    expect(ids((await finish(read(adapter, newKey())))[0])).toEqual([1])
    expect(tokenRequests()).toHaveLength(2)
  })
})

describe('one conversation, one read at a time', () => {
  const gaps = (times: number[]): number[] => times.slice(1).map((time, i) => time - times[i]!)

  it('starts the requests of one conversation 1200 ms apart, whoever asks', async () => {
    const adapter = await connectedAdapter()
    const otherBot = await connectedAdapter(TEAMS_GRAPH.otherAppId)
    const key = newKey()
    answerGraph = ({ url }) =>
      url.pathname.endsWith('/replies') ? json(graphPage([message(1)])) : json(message(0))
    const results = [
      read(adapter, key, thread(key, '1700000000001')),
      read(otherBot, key, thread(key, '1700000000002')),
      read(adapter, key, thread(key, '1700000000003')),
    ]
    const outcomes = await finish(...results)
    expect(outcomes.map(ids)).toEqual([[1], [1], [1]])
    expect(gaps(starts())).toEqual([1200, 1200, 1200, 1200, 1200])
    // Each read makes its two requests before the next one starts.
    expect(paths().map(path => path.match(/17000000000(\d+)/)?.[1])).toEqual([
      '01',
      '01',
      '02',
      '02',
      '03',
      '03',
    ])
    expect(new Set(tokenRequests().map(r => r.clientId)).size).toBe(2)
    expect(graphRequests()[2]?.token).not.toBe(graphRequests()[0]?.token)
  })

  it('keeps the pace across a new connection', async () => {
    const adapter = await connectedAdapter()
    const key = newKey()
    await finish(read(adapter, key))
    await adapter.connect(credentials())
    const [second] = await finish(read(adapter, key))
    expect(ids(second)).toEqual([1])
    expect(gaps(starts())).toEqual([1200])
  })

  it('does not wait for another conversation', async () => {
    const adapter = await connectedAdapter()
    await finish(read(adapter, newKey()))
    requests = []
    const beganMs = performance.now()
    await finish(read(adapter, newKey()), read(adapter, newKey()))
    expect(starts()).toEqual([beganMs, beganMs])
  })

  it('runs the next read after one that fails', async () => {
    const adapter = await connectedAdapter()
    const key = newKey()
    answerGraph = (_, index) => (index === 0 ? pending() : json(graphPage([message(index)])))
    const [failed, next] = await finish(read(adapter, key), read(adapter, key))
    expect(failed).toMatchObject({ reason: 'teams_unavailable', detail: 'request_timeout' })
    expect(ids(next)).toEqual([1])
    expect(gaps(starts())).toEqual([15_000])
  })

  it('serves reads in the order they began, and one that is never used blocks nobody', async () => {
    const adapter = await connectedAdapter()
    const key = newKey()
    const holder = read(adapter, key, thread(key, '1700000000001'))
    const second = begin(adapter, key)
    begin(adapter, key)
    const third = begin(adapter, key)
    const results = [
      holder,
      third.readEntries(thread(key, '1700000000003'), 200, UNLISTED),
      second.readEntries(thread(key, '1700000000002'), 200, UNLISTED),
    ]
    answerGraph = ({ url }) =>
      url.pathname.endsWith('/replies') ? json(graphPage([message(1)])) : json(message(0))
    expect((await finish(...results)).map(ids)).toEqual([[1], [1], [1]])
    expect(
      paths()
        .filter(path => path.endsWith('/replies'))
        .map(path => path.match(/17000000000(\d+)/)?.[1])
    ).toEqual(['01', '02', '03'])
  })

  it('ends a read whose time is over in the queue, and the next does not wait for it', async () => {
    const adapter = await connectedAdapter()
    const key = newKey()
    answerGraph = ({ url }) =>
      url.pathname.endsWith('/replies') ? json(graphPage([message(1)])) : json(message(0))
    const beganMs = performance.now()
    const many = Array.from({ length: 15 }, () => read(adapter, key, thread(key)))
    const outcomes = await finish(...many)
    const served = outcomes.filter(outcome => outcome.entries)
    // Two requests each: twelve fit in 30 s, and the thirteenth ends between its two.
    expect(served).toHaveLength(12)
    expect(outcomes.slice(12).map(({ reason, detail }) => [reason, detail])).toEqual([
      ['teams_unavailable', 'time_over'],
      ['rate_limited', 'turn_time_over'],
      ['rate_limited', 'turn_time_over'],
    ])
    for (const outcome of outcomes) {
      expect(outcome.endMs - beganMs).toBeLessThanOrEqual(30_000)
    }
    const [next] = await finish(read(adapter, key, thread(key)))
    expect(ids(next)).toEqual([1])
    expect(starts()).toHaveLength(27)
    for (const gap of gaps(starts())) {
      expect(gap).toBeGreaterThanOrEqual(1200)
      expect(gap).toBeLessThan(1400)
    }
  })

  it('gives the time left in whole milliseconds, from the start of the read', async () => {
    const reader = begin(await connectedAdapter(), newKey())
    expect(reader.remainingMs()).toBe(30_000)
    await vi.advanceTimersByTimeAsync(12_345)
    expect(reader.remainingMs()).toBe(17_655)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(reader.remainingMs()).toBe(0)
  })
})
