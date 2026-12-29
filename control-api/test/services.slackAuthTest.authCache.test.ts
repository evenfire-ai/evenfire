import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SLACK_BOT_USER_ID_MAX_ENTRIES,
  type SlackAuthTestResult,
  createSlackAuthTestCache,
} from '../src/services/slackAuthTest.js'

const START = new Date('2026-12-03T10:00:00.000Z')
const CACHE_MS = 60_000

function okAnswer(token: string): SlackAuthTestResult {
  return {
    ok: true,
    userId: `U-${token}`,
    teamId: `T-${token}`,
    scopes: ['chat:write', `scope-of-${token}`],
  }
}

function failedAnswer(retryAfterSeconds: number | null): SlackAuthTestResult {
  return { ok: false, providerError: 'http_429', httpStatus: 429, retryAfterSeconds }
}

function advance(ms: number): void {
  vi.setSystemTime(Date.now() + ms)
}

describe('the auth.test cache for the email lookup', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(START)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('serves the team, bot user and scopes for 60 s, then calls again', async () => {
    const authTest = vi.fn(async (token: string) => okAnswer(token))
    const cached = createSlackAuthTestCache(authTest)

    expect(await cached('token-a')).toEqual(okAnswer('token-a'))
    expect(authTest).toHaveBeenCalledTimes(1)

    advance(CACHE_MS - 1)
    expect(await cached('token-a')).toEqual(okAnswer('token-a'))
    expect(authTest).toHaveBeenCalledTimes(1)

    advance(1)
    expect(await cached('token-a')).toEqual(okAnswer('token-a'))
    expect(authTest).toHaveBeenCalledTimes(2)
  })

  it('shows scopes granted to the same token once the entry has expired', async () => {
    let scopes = ['chat:write']
    const authTest = vi.fn(
      async (token: string): Promise<SlackAuthTestResult> => ({
        ok: true,
        userId: `U-${token}`,
        teamId: `T-${token}`,
        scopes,
      })
    )
    const cached = createSlackAuthTestCache(authTest)

    expect(await cached('token-a')).toMatchObject({ scopes: ['chat:write'] })
    scopes = ['chat:write', 'users:read.email']
    expect(await cached('token-a')).toMatchObject({ scopes: ['chat:write'] })
    expect(authTest).toHaveBeenCalledTimes(1)

    advance(CACHE_MS)
    expect(await cached('token-a')).toMatchObject({ scopes: ['chat:write', 'users:read.email'] })
    expect(authTest).toHaveBeenCalledTimes(2)
  })

  it('keeps one entry per token, so a rotated token is read again', async () => {
    const authTest = vi.fn(async (token: string) => okAnswer(token))
    const cached = createSlackAuthTestCache(authTest)

    await cached('token-a')
    expect(await cached('token-b')).toEqual(okAnswer('token-b'))
    expect(await cached('token-a')).toEqual(okAnswer('token-a'))
    expect(await cached('token-b')).toEqual(okAnswer('token-b'))
    expect(authTest.mock.calls.map(([token]) => token)).toEqual(['token-a', 'token-b'])
  })

  it('does not keep a failed or a thrown read', async () => {
    const networkError = new TypeError('fetch failed')
    const authTest = vi
      .fn<(token: string) => Promise<SlackAuthTestResult>>()
      .mockResolvedValueOnce(failedAnswer(null))
      .mockRejectedValueOnce(networkError)
      .mockResolvedValueOnce(okAnswer('token-a'))
    const cached = createSlackAuthTestCache(authTest)

    expect(await cached('token-a')).toEqual(failedAnswer(null))
    await expect(cached('token-a')).rejects.toBe(networkError)
    expect(await cached('token-a')).toEqual(okAnswer('token-a'))
    expect(authTest).toHaveBeenCalledTimes(3)
    // The success is kept.
    expect(await cached('token-a')).toEqual(okAnswer('token-a'))
    expect(authTest).toHaveBeenCalledTimes(3)
  })

  it('calls again after the 30 s wait a failed read named', async () => {
    const authTest = vi
      .fn<(token: string) => Promise<SlackAuthTestResult>>()
      .mockResolvedValueOnce(failedAnswer(30))
      .mockResolvedValueOnce(okAnswer('token-a'))
    const cached = createSlackAuthTestCache(authTest)

    expect(await cached('token-a')).toEqual(failedAnswer(30))
    advance(30_000)
    expect(await cached('token-a')).toEqual(okAnswer('token-a'))
    expect(authTest).toHaveBeenCalledTimes(2)
  })

  it('calls twice when two channels share a token whose read fails', async () => {
    // Known cost: a failure is not kept, so the second channel learns nothing
    // from the first one's failed read.
    const authTest = vi.fn(async () => failedAnswer(null))
    const cached = createSlackAuthTestCache(authTest)

    expect(await cached('shared-token')).toEqual(failedAnswer(null))
    advance(CACHE_MS / 2)
    expect(await cached('shared-token')).toEqual(failedAnswer(null))
    expect(authTest).toHaveBeenCalledTimes(2)
  })

  it('makes two calls and keeps one entry when two requests miss at once', async () => {
    const release: Array<(answer: SlackAuthTestResult) => void> = []
    const authTest = vi.fn(
      () => new Promise<SlackAuthTestResult>(resolve => void release.push(resolve))
    )
    const cached = createSlackAuthTestCache(authTest)

    const both = [cached('token-a'), cached('token-a')]
    expect(authTest).toHaveBeenCalledTimes(2)
    for (const resolve of release) resolve(okAnswer('token-a'))
    expect(await Promise.all(both)).toEqual([okAnswer('token-a'), okAnswer('token-a')])

    expect(await cached('token-a')).toEqual(okAnswer('token-a'))
    expect(authTest).toHaveBeenCalledTimes(2)
  })

  it("passes the caller's signal to the read", async () => {
    const authTest = vi.fn(async (token: string, _options?: { signal: AbortSignal | null }) =>
      okAnswer(token)
    )
    const cached = createSlackAuthTestCache(authTest)
    const { signal } = new AbortController()

    await cached('token-a', { signal })
    expect(authTest).toHaveBeenCalledTimes(1)
    expect(authTest.mock.calls[0][1]?.signal).toBe(signal)
  })

  it('drops the oldest entry when it is full', async () => {
    const authTest = vi.fn(async (token: string) => okAnswer(token))
    const cached = createSlackAuthTestCache(authTest)

    for (let i = 0; i <= SLACK_BOT_USER_ID_MAX_ENTRIES; i += 1) await cached(`token-${i}`)
    expect(authTest).toHaveBeenCalledTimes(SLACK_BOT_USER_ID_MAX_ENTRIES + 1)

    // The second token is still kept; the first one made room for the last.
    await cached('token-1')
    expect(authTest).toHaveBeenCalledTimes(SLACK_BOT_USER_ID_MAX_ENTRIES + 1)
    await cached('token-0')
    expect(authTest).toHaveBeenCalledTimes(SLACK_BOT_USER_ID_MAX_ENTRIES + 2)
  })
})
