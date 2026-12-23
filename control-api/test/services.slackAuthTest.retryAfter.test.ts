import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { config } from '../src/config.js'
import { slackAuthTest, slackUsersInfoEmail } from '../src/services/slackAuthTest.js'
import {
  type FakeAuthTestAnswer,
  type FakeSlackAuthTest,
  startFakeSlackAuthTest,
} from './helpers/fakeSlackAuthTest.js'

const USER_ID = 'U0FIXTURE1'

type CallOptions = { signal: AbortSignal | null }

const METHODS = [
  {
    method: 'auth.test',
    path: '/api/auth.test',
    call: (token: string, options?: CallOptions) => slackAuthTest(token, options),
  },
  {
    method: 'users.info',
    path: `/api/users.info?user=${USER_ID}`,
    call: (token: string, options?: CallOptions) => slackUsersInfoEmail(token, USER_ID, options),
  },
]

function retryAfter(value: string): Record<string, string> {
  return { 'retry-after': value }
}

const FAILURES: Array<{
  name: string
  answer: Omit<Extract<FakeAuthTestAnswer, { kind: 'json' }>, 'kind'>
  expected: { providerError: string; httpStatus: number; retryAfterSeconds: number | null }
}> = [
  {
    name: 'a 429 with Retry-After: 30',
    answer: { status: 429, body: {}, headers: retryAfter('30') },
    expected: { providerError: 'http_429', httpStatus: 429, retryAfterSeconds: 30 },
  },
  {
    name: 'a 429 without the header',
    answer: { status: 429, body: {} },
    expected: { providerError: 'http_429', httpStatus: 429, retryAfterSeconds: null },
  },
  {
    name: 'a 503 without the header',
    answer: { status: 503, body: {} },
    expected: { providerError: 'http_503', httpStatus: 503, retryAfterSeconds: null },
  },
  ...(
    [
      ['0', null],
      ['-1', null],
      ['abc', null],
      ['30abc', null],
      ['1.5', null],
      ['600', 600],
      ['100000', 600],
    ] as const
  ).map(([value, seconds]) => ({
    name: `a 429 with Retry-After: ${value}`,
    answer: { status: 429, body: {}, headers: retryAfter(value) },
    expected: { providerError: 'http_429', httpStatus: 429, retryAfterSeconds: seconds },
  })),
  {
    name: 'a ratelimited body with the header',
    answer: {
      status: 200,
      body: { ok: false, error: 'ratelimited' },
      headers: retryAfter('45'),
    },
    expected: { providerError: 'ratelimited', httpStatus: 200, retryAfterSeconds: 45 },
  },
  {
    name: 'a ratelimited body without the header',
    answer: { status: 200, body: { ok: false, error: 'ratelimited' } },
    expected: { providerError: 'ratelimited', httpStatus: 200, retryAfterSeconds: null },
  },
  {
    name: 'a 200 whose body is not an object',
    answer: { status: 200, body: 'not an object' },
    expected: { providerError: 'http_200', httpStatus: 200, retryAfterSeconds: null },
  },
]

describe('a failed Slack call keeps its status and Retry-After', () => {
  let slack: FakeSlackAuthTest
  let previousRoot: string
  let token: string

  beforeAll(async () => {
    slack = await startFakeSlackAuthTest()
    previousRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = slack.baseUrl
  })

  beforeEach(() => {
    token = `xoxb-fake-${randomBytes(8).toString('hex')}`
  })

  afterEach(() => {
    slack.reset()
  })

  afterAll(async () => {
    config.workflowApprovalSlackApiRoot = previousRoot
    await slack.close()
  })

  describe.each(METHODS)('$method', ({ path, call }) => {
    it.each(FAILURES)('$name', async ({ answer, expected }) => {
      slack.answer(token, { kind: 'json', ...answer })

      expect(await call(token)).toEqual({ ok: false, ...expected })
      expect(slack.requests).toEqual([{ path, token }])
    })

    it("an abort of the caller's signal reads as a timeout, whatever its reason", async () => {
      slack.answer(token, { kind: 'hang' })
      const caller = new AbortController()

      const pending = call(token, { signal: caller.signal })
      await vi.waitFor(() => expect(slack.requests).toEqual([{ path, token }]))
      const abortedAt = Date.now()
      caller.abort(new Error('the caller has no time left'))

      expect(await pending).toEqual({
        ok: false,
        providerError: 'timeout',
        httpStatus: null,
        retryAfterSeconds: null,
      })
      // Well before the call's own 3000 ms limit.
      expect(Date.now() - abortedAt).toBeLessThan(1500)
    })

    it('a signal that never aborts leaves the time limit of the call in place', async () => {
      slack.answer(token, { kind: 'hang' })
      const startedAt = Date.now()

      expect(await call(token, { signal: new AbortController().signal })).toEqual({
        ok: false,
        providerError: 'timeout',
        httpStatus: null,
        retryAfterSeconds: null,
      })
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2900)
      expect(slack.requests).toEqual([{ path, token }])
    })
  })

  it('a successful answer carries neither field', async () => {
    slack.identity(token, 'T0FIXTURE1', USER_ID)

    expect(await slackAuthTest(token, { signal: null })).toEqual({
      ok: true,
      userId: USER_ID,
      teamId: 'T0FIXTURE1',
      scopes: null,
    })
    expect(slack.requests).toEqual([{ path: '/api/auth.test', token }])
  })
})
