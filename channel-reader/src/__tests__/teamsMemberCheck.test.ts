import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamsAdapter } from '../channels/teams'
import { TeamsContextReadError, type TeamsConversationReader } from '../teamsContextTypes'
import { TEAMS_GRAPH } from './fixtures/teamsGraph'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const TENANT = TEAMS_GRAPH.tenantId

interface MemberRequest {
  url: string
  userId: string
  token: string | null
  startMs: number
}

let memberRequests: MemberRequest[] = []
let tokenRequests = 0
let answerMember: (userId: string, index: number) => Response | Promise<Response>
let answerLogin: () => Response | Promise<Response>
let warnings: string[] = []

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status })
const pending = (): Promise<Response> => new Promise(() => undefined)

/** The Bot Connector's answer about a member. */
const member = (userId: string, overrides: Record<string, unknown> = {}): Response =>
  json({
    id: '29:fixture',
    name: 'Fixture Person',
    aadObjectId: userId,
    email: 'person@example.com',
    userPrincipalName: 'person@example.com',
    tenantId: TENANT,
    userRole: 'user',
    ...overrides,
  })
const connectorError = (code: string, status: number): Response =>
  json({ error: { code, message: 'fixture error' } }, status)
const notInConversation = (): Response => connectorError('MemberNotFoundInConversation', 404)

/** Stands for the login service and the Bot Connector; as `fetch` does, it ends on abort. */
async function fakeFetch(input: string | URL, init: RequestInit): Promise<Response> {
  const url = new URL(input)
  const aborted = new Promise<never>((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
  })
  if (url.hostname === 'login.microsoftonline.com') {
    expect((init.body as URLSearchParams).get('scope')).toBe(
      'https://api.botframework.com/.default'
    )
    tokenRequests += 1
    return Promise.race([answerLogin(), aborted])
  }
  const userId = decodeURIComponent(url.pathname.split('/').at(-1)!)
  memberRequests.push({
    url: url.href,
    userId,
    token: new Headers(init.headers).get('authorization')?.replace('Bearer ', '') ?? null,
    startMs: performance.now(),
  })
  expect(init.redirect).toBe('manual')
  return Promise.race([answerMember(userId, memberRequests.length - 1), aborted])
}

let conversation = 0
/** The pace outlives a test, so each one asks about conversations of its own. */
const newKey = (): string => `19:member-${++conversation}@thread.v2`
const person = (n: number): string => `00000000-0000-4000-9000-${n.toString(16).padStart(12, '0')}`
const people = (count: number): string[] => Array.from({ length: count }, (_, n) => person(n))

const credentials = {
  teamsAppId: TEAMS_GRAPH.appId,
  teamsAppPassword: 'fixture-secret',
  teamsTenantId: TENANT,
}

async function connectedAdapter(): Promise<TeamsAdapter> {
  const adapter = new TeamsAdapter()
  await adapter.connect(credentials)
  return adapter
}

const begin = (
  adapter: TeamsAdapter,
  conversationKey: string,
  serviceUrl: string | null = SERVICE_URL
): TeamsConversationReader => adapter.beginConversationRead({ conversationKey, serviceUrl })

/** The members named, or the failure of the read. */
type Outcome = { members: string[] } | { reason: string; detail: string | null }

async function check(reader: TeamsConversationReader, userIds: string[]): Promise<Outcome> {
  let outcome: Outcome | undefined
  void reader.organizationMembers(userIds).then(
    members => {
      outcome = { members: [...members] }
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(TeamsContextReadError)
      const { reason, detail } = error as TeamsContextReadError
      outcome = { reason, detail }
    }
  )
  for (let step = 0; !outcome && step < 1000; step += 1) await vi.advanceTimersByTimeAsync(100)
  if (!outcome) throw new Error('the check did not end')
  return outcome
}

const asked = (): string[] => memberRequests.map(request => request.userId)
const stops = (): string[] =>
  warnings
    .map(line => JSON.parse(line) as { msg: string; message: string })
    .filter(line => line.msg === 'teams_member_checks_stopped')
    .map(line => line.message)

beforeEach(() => {
  vi.useFakeTimers()
  memberRequests = []
  tokenRequests = 0
  answerMember = userId => member(userId)
  answerLogin = () => json({ access_token: `fixture-token-${tokenRequests}`, expires_in: 3600 })
  vi.stubGlobal('fetch', fakeFetch)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  warnings = []
  vi.spyOn(console, 'warn').mockImplementation(line => {
    warnings.push(String(line))
  })
})

afterEach(() => {
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('member of the organization', () => {
  it('asks for each person by object id, at the address that came with the question', async () => {
    const adapter = await connectedAdapter()
    const key = newKey()
    // The adapter knows no service URL for this conversation.
    expect(await check(begin(adapter, key), [person(1), person(2)])).toEqual({
      members: [person(1), person(2)],
    })
    const members = `https://smba.trafficmanager.net/amer/v3/conversations/${encodeURIComponent(key)}/members`
    expect(memberRequests.map(({ url, token }) => [url, token])).toEqual([
      [`${members}/${person(1)}`, 'fixture-token-1'],
      [`${members}/${person(2)}`, 'fixture-token-1'],
    ])
    expect(tokenRequests).toBe(1)
  })

  it.each<[string, (userId: string) => Response, boolean]>([
    ['a member', userId => member(userId), true],
    [
      'a member whose ids come in upper case',
      userId => member(userId.toUpperCase(), { tenantId: TENANT.toUpperCase() }),
      true,
    ],
    ['a guest by role', userId => member(userId, { userRole: 'guest' }), false],
    ['a person without a role', userId => member(userId, { userRole: undefined }), false],
    [
      'a guest by sign-in name',
      userId => member(userId, { userPrincipalName: 'p_example.com#EXT#@example.org' }),
      false,
    ],
    [
      'a person of another tenant',
      userId => member(userId, { tenantId: '00000000-0000-4000-8000-0000000000af' }),
      false,
    ],
    ['another person', () => member(person(99)), false],
    ['a person who left', notInConversation, false],
  ])('%s, and keeps the answer', async (_, answer, isMember) => {
    const adapter = await connectedAdapter()
    const key = newKey()
    answerMember = answer
    // An id with letters: upper case changes it.
    const userId = person(0xab)
    const expected = { members: isMember ? [userId] : [] }
    expect(await check(begin(adapter, key), [userId])).toEqual(expected)
    expect(await check(begin(adapter, key), [userId])).toEqual(expected)
    expect(asked()).toEqual([userId])
    expect(stops()).toEqual([])
  })

  it('keeps an answer 10 minutes, for its conversation and its connection', async () => {
    const adapter = await connectedAdapter()
    const left = newKey()
    const other = newKey()
    answerMember = notInConversation
    await check(begin(adapter, left), [person(1)])
    answerMember = userId => member(userId)
    // The same person writes in another conversation.
    expect(await check(begin(adapter, other), [person(1)])).toEqual({ members: [person(1)] })
    expect(memberRequests).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(9 * 60_000)
    expect(await check(begin(adapter, left), [person(1)])).toEqual({ members: [] })
    expect(memberRequests).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await check(begin(adapter, left), [person(1)])).toEqual({ members: [person(1)] })
    expect(memberRequests).toHaveLength(3)

    await adapter.connect(credentials)
    await check(begin(adapter, left), [person(1)])
    expect(memberRequests).toHaveLength(4)
    expect(tokenRequests).toBe(2)
    await adapter.disconnect()
    await adapter.connect(credentials)
    await check(begin(adapter, left), [person(1)])
    expect(memberRequests).toHaveLength(5)
    expect(tokenRequests).toBe(3)
  })

  it('keeps 5000 answers and drops the oldest', async () => {
    const adapter = await connectedAdapter()
    const key = newKey()
    const many = people(5001)
    for (let first = 0; first < many.length; first += 50) {
      await check(begin(adapter, key), many.slice(first, first + 50))
      // 50 answers take 5 s: all of them stay within 10 minutes.
    }
    expect(memberRequests).toHaveLength(5001)
    await check(begin(adapter, key), [person(1), person(5000)])
    expect(memberRequests).toHaveLength(5001)
    await check(begin(adapter, key), [person(0)])
    expect(memberRequests).toHaveLength(5002)
    // 5000 answers can take more than the default 5 s on a busy machine.
  }, 30_000)

  it('asks at most 50 people of a read, in the order given', async () => {
    const adapter = await connectedAdapter()
    const key = newKey()
    await check(begin(adapter, key), [person(0)])
    memberRequests = []

    const reader = begin(adapter, key)
    const outcome = await check(reader, people(60))
    // The kept answer takes no place among the 50.
    expect(asked()).toEqual(people(51).slice(1))
    expect(outcome).toEqual({ members: people(51) })
    expect(await check(reader, [person(55), person(1)])).toEqual({ members: [person(1)] })
    expect(memberRequests).toHaveLength(50)
  })

  it('starts the checks of one conversation 100 ms apart, whatever read or bot makes them', async () => {
    const adapter = await connectedAdapter()
    const otherBot = await connectedAdapter()
    const key = newKey()
    const other = check(begin(otherBot, key), [person(3), person(4)])
    await check(begin(adapter, key), [person(1), person(2)])
    await other
    const times = memberRequests.map(request => request.startMs)
    expect(new Set(asked())).toEqual(new Set([1, 2, 3, 4].map(person)))
    expect(times.map(time => time - times[0]!)).toEqual([0, 100, 200, 300])

    await check(begin(adapter, newKey()), [person(5)])
    expect(memberRequests).toHaveLength(5)
  })
})

describe('when the Bot Connector cannot serve', () => {
  it.each<[string, () => Response | Promise<Response>, string]>([
    ['429', () => connectorError('Throttled', 429), 'member_http_429'],
    ['503', () => connectorError('Down', 503), 'member_http_503'],
    ['a network error', () => Promise.reject(new TypeError('fetch failed')), 'request_failed'],
    ['no answer in 15 s', pending, 'request_failed'],
  ])('%s stops the checks and the read goes on', async (_, answer, message) => {
    const adapter = await connectedAdapter()
    const key = newKey()
    answerMember = (userId, index) => (index === 1 ? answer() : member(userId))
    const reader = begin(adapter, key)
    expect(await check(reader, people(4))).toEqual({ members: [person(0)] })
    expect(asked()).toEqual([person(0), person(1)])
    expect(stops()).toEqual([message])
    // Nobody else is asked in this read; a kept answer still counts.
    expect(await check(reader, [person(0), person(2)])).toEqual({ members: [person(0)] })
    expect(memberRequests).toHaveLength(2)
    // The person without an answer is asked again by the next read.
    answerMember = userId => member(userId)
    expect(await check(begin(adapter, key), [person(1)])).toEqual({ members: [person(1)] })
  })

  it('the end of the time stops the checks and the read goes on', async () => {
    const adapter = await connectedAdapter()
    answerMember = userId => new Promise(resolve => setTimeout(() => resolve(member(userId)), 9000))
    const reader = begin(adapter, newKey())
    expect(await check(reader, people(5))).toEqual({ members: people(3) })
    expect(memberRequests).toHaveLength(4)
    expect(reader.remainingMs()).toBe(0)
    expect(stops()).toEqual(['request_failed'])
    await vi.advanceTimersByTimeAsync(9000)
  })

  it('a login service that cannot serve stops the checks; one that refuses fails the read', async () => {
    const adapter = await connectedAdapter()
    answerLogin = () => json({}, 503)
    expect(await check(begin(adapter, newKey()), [person(1)])).toEqual({ members: [] })
    expect(stops()).toEqual(['token_unavailable'])
    answerLogin = () => json({ error: 'invalid_client' }, 401)
    expect(await check(begin(adapter, newKey()), [person(1)])).toEqual({
      reason: 'teams_unavailable',
      detail: 'token_http_401',
    })
    expect(tokenRequests).toBe(2)
    expect(memberRequests).toEqual([])
  })
})

describe('an answer that is not about the member fails the read', () => {
  it.each<[string, () => Response, string]>([
    ['400', () => connectorError('BadArgument', 400), 'member_http_400'],
    ['401', () => connectorError('Unauthorized', 401), 'member_http_401'],
    ['403', () => connectorError('BotNotInConversationRoster', 403), 'member_http_403'],
    ['another 404', () => connectorError('ConversationNotFound', 404), 'member_http_404'],
    ['a 404 without a code', () => json({}, 404), 'member_http_404'],
    ['a redirect', () => new Response(null, { status: 307 }), 'member_http_307'],
    ['no JSON', () => new Response('<html>'), 'answer_not_json'],
    ['a list', () => json([]), 'member_answer_invalid'],
  ])('%s', async (_, answer, detail) => {
    const adapter = await connectedAdapter()
    const key = newKey()
    answerMember = answer
    expect(await check(begin(adapter, key), people(3))).toEqual({
      reason: 'teams_unavailable',
      detail,
    })
    expect(asked()).toEqual([person(0)])
    // Nothing was kept, and only a refused token is asked for again.
    answerMember = userId => member(userId)
    expect(await check(begin(adapter, key), [person(0)])).toEqual({ members: [person(0)] })
    expect(tokenRequests).toBe(detail === 'member_http_401' ? 2 : 1)
  })

  it.each([null, '', 'https://example.com/', 'http://smba.trafficmanager.net/amer/'])(
    'the service URL %j: no token leaves',
    async serviceUrl => {
      const adapter = await connectedAdapter()
      const key = newKey()
      const reader = begin(adapter, key, serviceUrl)
      expect(await check(reader, [])).toEqual({ members: [] })
      expect(await check(reader, [person(1)])).toEqual({
        reason: 'teams_unavailable',
        detail: 'service_url_refused',
      })
      expect([tokenRequests, memberRequests.length]).toEqual([0, 0])
      // The same conversation answers with the address of another question.
      expect(await check(begin(adapter, key), [person(1)])).toEqual({ members: [person(1)] })
      expect(await check(reader, [person(1)])).toEqual({ members: [person(1)] })
    }
  )

  it.each<[string, (adapter: TeamsAdapter) => Promise<void>]>([
    ['a new connection', adapter => adapter.connect(credentials)],
    ['a disconnection', adapter => adapter.disconnect()],
  ])('%s during a check: the answer is not kept', async (_, change) => {
    const adapter = await connectedAdapter()
    const key = newKey()
    answerMember = async userId => {
      if (memberRequests.length === 1) await change(adapter)
      return member(userId)
    }
    const reader = begin(adapter, key)
    const changed = { reason: 'teams_unavailable', detail: 'connection_changed' }
    expect(await check(reader, people(2))).toEqual(changed)
    expect(asked()).toEqual([person(0)])
    expect(await check(reader, [])).toEqual(changed)
    expect(() => reader.assertConnected()).toThrow(TeamsContextReadError)

    await adapter.connect(credentials)
    expect(await check(begin(adapter, key), [person(0)])).toEqual({ members: [person(0)] })
    expect(asked()).toEqual([person(0), person(0)])
    expect(tokenRequests).toBe(2)
  })
})
