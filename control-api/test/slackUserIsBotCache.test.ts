import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { config } from '../src/config.js'
import {
  SLACK_BOT_USER_ID_MAX_ENTRIES,
  SLACK_BOT_USER_ID_TTL_MS,
  SLACK_USER_IS_BOT_TIMEOUT_MS,
  type SlackUserIsBotResult,
  createSlackUserIsBotCache,
  slackUserIsBot,
} from '../src/services/slackAuthTest.js'
import { type FakeSlackWebApi, startFakeSlackWebApi } from './helpers/fakeSlackWebApi.js'

// C6 S4, the `users.info` half (X6): Slack's answers through a stub server, and
// the cache bounds (R58-R62, R98).

let fake: FakeSlackWebApi
let previousSlackApiRoot: string

beforeAll(async () => {
  fake = await startFakeSlackWebApi()
  previousSlackApiRoot = config.workflowApprovalSlackApiRoot
  config.workflowApprovalSlackApiRoot = fake.baseUrl
})

afterAll(async () => {
  config.workflowApprovalSlackApiRoot = previousSlackApiRoot
  await fake.close()
})

beforeEach(() => fake.reset())

afterEach(() => {
  vi.useRealTimers()
})

function token(): string {
  return `xoxb-fixture-${randomUUID()}`
}

const USER = 'U0BOTB00002'

describe('slackUserIsBot: Slack answers (R58-R60)', () => {
  it('is_bot true and false', async () => {
    const botToken = token()
    fake.user(botToken, USER, { kind: 'user', isBot: true })
    fake.user(botToken, 'U0PERSON001', { kind: 'user', isBot: false })
    expect(await slackUserIsBot(botToken, USER)).toEqual({ ok: true, isBot: true })
    expect(await slackUserIsBot(botToken, 'U0PERSON001')).toEqual({ ok: true, isBot: false })
    expect(fake.usersInfoCalls()).toHaveLength(2)
  })

  it('user_not_found and user_not_visible are not a bot', async () => {
    const botToken = token()
    fake.user(botToken, USER, { kind: 'error', error: 'user_not_found' })
    fake.user(botToken, 'U0PERSON001', { kind: 'error', error: 'user_not_visible' })
    expect(await slackUserIsBot(botToken, USER)).toEqual({ ok: true, isBot: false })
    expect(await slackUserIsBot(botToken, 'U0PERSON001')).toEqual({ ok: true, isBot: false })
    expect(fake.usersInfoCalls()).toHaveLength(2)
  })

  it('other Slack errors, HTTP failures and rate limits are failures, never "not a bot"', async () => {
    const botToken = token()
    fake.user(botToken, 'U0ERRORS001', { kind: 'error', error: 'invalid_auth' })
    fake.user(botToken, 'U0ERRORS002', { kind: 'error', error: 'ratelimited' })
    fake.user(botToken, 'U0ERRORS003', { kind: 'status', status: 500 })
    fake.user(botToken, 'U0ERRORS004', { kind: 'status', status: 429 })
    expect(await slackUserIsBot(botToken, 'U0ERRORS001')).toEqual({
      ok: false,
      providerError: 'invalid_auth',
    })
    expect(await slackUserIsBot(botToken, 'U0ERRORS002')).toEqual({
      ok: false,
      providerError: 'ratelimited',
    })
    expect(await slackUserIsBot(botToken, 'U0ERRORS003')).toEqual({
      ok: false,
      providerError: 'http_500',
    })
    expect(await slackUserIsBot(botToken, 'U0ERRORS004')).toEqual({
      ok: false,
      providerError: 'http_429',
    })
    expect(fake.usersInfoCalls()).toHaveLength(4)
  })

  it('a network failure is thrown', async () => {
    const botToken = token()
    fake.user(botToken, USER, { kind: 'destroy' })
    await expect(slackUserIsBot(botToken, USER)).rejects.toThrow()
    expect(fake.usersInfoCalls(USER)).toHaveLength(1)
  })

  it('times out after 1,000 ms, not 3,000', async () => {
    expect(SLACK_USER_IS_BOT_TIMEOUT_MS).toBe(1000)
    const botToken = token()
    // Answers after 1,500 ms: inside the 3,000 ms of the other calls, outside this limit.
    fake.user(botToken, USER, { kind: 'user', isBot: true, delayMs: 1500 })
    const started = Date.now()
    const result = await slackUserIsBot(botToken, USER)
    const elapsed = Date.now() - started
    expect(result).toEqual({ ok: false, providerError: 'timeout' })
    expect(elapsed).toBeGreaterThanOrEqual(900)
    expect(elapsed).toBeLessThan(1500)
    expect(fake.usersInfoCalls(USER)).toHaveLength(1)
  })
})

function countingUserIsBot(answer: (userId: string) => SlackUserIsBotResult | Error) {
  const calls: string[] = []
  return {
    calls,
    userIsBot: async (_botToken: string, userId: string): Promise<SlackUserIsBotResult> => {
      calls.push(userId)
      const result = answer(userId)
      if (result instanceof Error) throw result
      return result
    },
  }
}

function productionCache(userIsBot: ReturnType<typeof countingUserIsBot>['userIsBot']) {
  return createSlackUserIsBotCache({
    ttlMs: SLACK_BOT_USER_ID_TTL_MS,
    maxEntries: SLACK_BOT_USER_ID_MAX_ENTRIES,
    userIsBot,
  })
}

describe('createSlackUserIsBotCache (X6, I7 bounds)', () => {
  it('keeps answers per token and user, including "not a bot"', async () => {
    const counter = countingUserIsBot(userId => ({ ok: true, isBot: userId === USER }))
    const cache = productionCache(counter.userIsBot)
    const botToken = token()
    expect(await cache.resolve(botToken, USER)).toEqual({ ok: true, isBot: true })
    expect(await cache.resolve(botToken, 'U0PERSON001')).toEqual({ ok: true, isBot: false })
    expect(await cache.resolve(botToken, USER)).toEqual({ ok: true, isBot: true })
    expect(await cache.resolve(botToken, 'U0PERSON001')).toEqual({ ok: true, isBot: false })
    expect(counter.calls).toEqual([USER, 'U0PERSON001'])
    // Another token is another key.
    await cache.resolve(token(), USER)
    expect(counter.calls).toEqual([USER, 'U0PERSON001', USER])
  })

  it('never keeps a failure or a thrown error', async () => {
    let fail: 'answer' | 'throw' | null = 'answer'
    const counter = countingUserIsBot(() =>
      fail === 'answer'
        ? { ok: false, providerError: 'timeout' }
        : fail === 'throw'
          ? new TypeError('fetch failed')
          : { ok: true, isBot: true }
    )
    const cache = productionCache(counter.userIsBot)
    const botToken = token()
    expect(await cache.resolve(botToken, USER)).toEqual({ ok: false, providerError: 'timeout' })
    fail = 'throw'
    await expect(cache.resolve(botToken, USER)).rejects.toThrow('fetch failed')
    fail = null
    expect(await cache.resolve(botToken, USER)).toEqual({ ok: true, isBot: true })
    expect(await cache.resolve(botToken, USER)).toEqual({ ok: true, isBot: true })
    expect(counter.calls).toHaveLength(3)
  })

  it('asks again for an entry older than the 10-minute TTL (R98)', async () => {
    expect(SLACK_BOT_USER_ID_TTL_MS).toBe(10 * 60_000)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-15T10:00:00.000Z'))
    const counter = countingUserIsBot(() => ({ ok: true, isBot: true }))
    const cache = productionCache(counter.userIsBot)
    const botToken = token()
    await cache.resolve(botToken, USER)
    vi.setSystemTime(new Date('2026-12-15T10:09:59.000Z'))
    await cache.resolve(botToken, USER)
    expect(counter.calls).toHaveLength(1)
    vi.setSystemTime(new Date('2026-12-15T10:10:00.001Z'))
    await cache.resolve(botToken, USER)
    expect(counter.calls).toHaveLength(2)
  })

  it('keeps at most 1,000 entries and drops the oldest first (R98)', async () => {
    expect(SLACK_BOT_USER_ID_MAX_ENTRIES).toBe(1000)
    const counter = countingUserIsBot(() => ({ ok: true, isBot: false }))
    const cache = productionCache(counter.userIsBot)
    const botToken = token()
    const ids = Array.from({ length: 1001 }, (_, i) => `U0FILL${String(i).padStart(5, '0')}`)
    for (const id of ids) await cache.resolve(botToken, id)
    expect(counter.calls).toHaveLength(1001)
    // The newest 1,000 are still kept.
    await cache.resolve(botToken, ids[1000])
    await cache.resolve(botToken, ids[1])
    expect(counter.calls).toHaveLength(1001)
    // The oldest was dropped when the 1,001st was kept.
    await cache.resolve(botToken, ids[0])
    expect(counter.calls).toHaveLength(1002)
    expect(counter.calls.at(-1)).toBe(ids[0])
  })
})

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('createSlackUserIsBotCache single-flight (X11)', () => {
  it('two overlapping resolves of one key make one call', async () => {
    const gate = deferred<SlackUserIsBotResult>()
    const calls: string[] = []
    const cache = createSlackUserIsBotCache({
      ttlMs: SLACK_BOT_USER_ID_TTL_MS,
      maxEntries: SLACK_BOT_USER_ID_MAX_ENTRIES,
      userIsBot: async (_botToken, userId) => {
        calls.push(userId)
        return gate.promise
      },
    })
    const botToken = token()
    const first = cache.resolve(botToken, USER)
    const second = cache.resolve(botToken, USER)
    expect(calls).toEqual([USER])
    gate.resolve({ ok: true, isBot: true })
    expect(await first).toEqual({ ok: true, isBot: true })
    expect(await second).toEqual({ ok: true, isBot: true })
    expect(calls).toEqual([USER])
  })

  it('a failed call is shared by the requests that overlap it, is not kept, and the next request calls again', async () => {
    const gate = deferred<SlackUserIsBotResult>()
    let calls = 0
    const cache = createSlackUserIsBotCache({
      ttlMs: SLACK_BOT_USER_ID_TTL_MS,
      maxEntries: SLACK_BOT_USER_ID_MAX_ENTRIES,
      userIsBot: async () => {
        calls += 1
        if (calls === 1) return gate.promise
        return { ok: true, isBot: true }
      },
    })
    const botToken = token()
    const first = cache.resolve(botToken, USER)
    const second = cache.resolve(botToken, USER)
    expect(calls).toBe(1)
    gate.resolve({ ok: false, providerError: 'ratelimited' })
    expect(await first).toEqual({ ok: false, providerError: 'ratelimited' })
    expect(await second).toEqual({ ok: false, providerError: 'ratelimited' })
    expect(calls).toBe(1)
    expect(await cache.resolve(botToken, USER)).toEqual({ ok: true, isBot: true })
    expect(calls).toBe(2)
  })

  it('a rejected call rejects every overlapping request, leaves nothing in flight, and creates no unhandled rejection', async () => {
    let unhandled = 0
    const onUnhandled = () => {
      unhandled += 1
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const gate = deferred<SlackUserIsBotResult>()
      let calls = 0
      const cache = createSlackUserIsBotCache({
        ttlMs: SLACK_BOT_USER_ID_TTL_MS,
        maxEntries: SLACK_BOT_USER_ID_MAX_ENTRIES,
        userIsBot: async () => {
          calls += 1
          if (calls === 1) return gate.promise
          return { ok: true, isBot: false }
        },
      })
      const botToken = token()
      const first = cache.resolve(botToken, USER)
      const second = cache.resolve(botToken, USER)
      expect(calls).toBe(1)
      gate.reject(new Error('network down'))
      await expect(first).rejects.toThrow('network down')
      await expect(second).rejects.toThrow('network down')
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(unhandled).toBe(0)
      expect(await cache.resolve(botToken, USER)).toEqual({ ok: true, isBot: false })
      expect(calls).toBe(2)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it("a timeout (providerError: 'timeout') is a failure like any other", async () => {
    const gate = deferred<SlackUserIsBotResult>()
    let calls = 0
    const cache = createSlackUserIsBotCache({
      ttlMs: SLACK_BOT_USER_ID_TTL_MS,
      maxEntries: SLACK_BOT_USER_ID_MAX_ENTRIES,
      userIsBot: async () => {
        calls += 1
        if (calls === 1) return gate.promise
        return { ok: true, isBot: true }
      },
    })
    const botToken = token()
    const first = cache.resolve(botToken, USER)
    const second = cache.resolve(botToken, USER)
    expect(calls).toBe(1)
    gate.resolve({ ok: false, providerError: 'timeout' })
    expect(await first).toEqual({ ok: false, providerError: 'timeout' })
    expect(await second).toEqual({ ok: false, providerError: 'timeout' })
    expect(calls).toBe(1)
    expect(await cache.resolve(botToken, USER)).toEqual({ ok: true, isBot: true })
    expect(calls).toBe(2)
  })

  it('a synchronous throw from userIsBot rejects and leaves nothing in flight', async () => {
    let calls = 0
    const cache = createSlackUserIsBotCache({
      ttlMs: SLACK_BOT_USER_ID_TTL_MS,
      maxEntries: SLACK_BOT_USER_ID_MAX_ENTRIES,
      userIsBot: (_botToken: string, _userId: string): Promise<SlackUserIsBotResult> => {
        calls += 1
        if (calls === 1) throw new Error('synchronous failure')
        return Promise.resolve({ ok: true, isBot: true })
      },
    })
    const botToken = token()
    await expect(cache.resolve(botToken, USER)).rejects.toThrow('synchronous failure')
    expect(calls).toBe(1)
    expect(await cache.resolve(botToken, USER)).toEqual({ ok: true, isBot: true })
    expect(calls).toBe(2)
  })

  it('different users or different tokens do not share a call', async () => {
    const gates = new Map<string, Deferred<SlackUserIsBotResult>>()
    const calls: string[] = []
    const cache = createSlackUserIsBotCache({
      ttlMs: SLACK_BOT_USER_ID_TTL_MS,
      maxEntries: SLACK_BOT_USER_ID_MAX_ENTRIES,
      userIsBot: async (botToken, userId) => {
        const callKey = `${botToken}:${userId}`
        calls.push(callKey)
        let gate = gates.get(callKey)
        if (!gate) {
          gate = deferred<SlackUserIsBotResult>()
          gates.set(callKey, gate)
        }
        return gate.promise
      },
    })
    const tokenA = token()
    const tokenB = token()
    const otherUser = 'U0PERSON001'
    const first = cache.resolve(tokenA, USER)
    const otherUserCall = cache.resolve(tokenA, otherUser)
    const otherTokenCall = cache.resolve(tokenB, USER)
    const joined = cache.resolve(tokenA, USER)
    expect(calls).toEqual([`${tokenA}:${USER}`, `${tokenA}:${otherUser}`, `${tokenB}:${USER}`])
    gates.get(`${tokenA}:${USER}`)!.resolve({ ok: true, isBot: true })
    gates.get(`${tokenA}:${otherUser}`)!.resolve({ ok: true, isBot: false })
    gates.get(`${tokenB}:${USER}`)!.resolve({ ok: false, providerError: 'ratelimited' })
    expect(await first).toEqual({ ok: true, isBot: true })
    expect(await joined).toEqual({ ok: true, isBot: true })
    expect(await otherUserCall).toEqual({ ok: true, isBot: false })
    expect(await otherTokenCall).toEqual({ ok: false, providerError: 'ratelimited' })
  })
})
