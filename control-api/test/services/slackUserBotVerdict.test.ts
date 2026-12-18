/**
 * `slackUserBotVerdict`, the `users.info` read of the `readableExternalBots`
 * save check (R1-L1), against the local fake Slack Web API.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { config } from '../../src/config.js'
import { slackUserBotVerdict } from '../../src/services/slackAuthTest.js'
import { type FakeSlackWebApi, startFakeSlackWebApi } from '../helpers/fakeSlackWebApi.js'

const TOKEN = 'xoxb-fixture-verdict'
const USER = 'U0VERDICT01'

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

beforeEach(() => {
  fake.reset()
})

describe('slackUserBotVerdict', () => {
  it('a bot user: bot', async () => {
    fake.user(TOKEN, USER, { kind: 'user', isBot: true })
    await expect(slackUserBotVerdict(TOKEN, USER)).resolves.toEqual({ ok: true, verdict: 'bot' })
    expect(fake.usersInfoCalls(USER).map(call => call.token)).toEqual([TOKEN])
  })

  it('a human: not_bot', async () => {
    fake.user(TOKEN, USER, { kind: 'user', isBot: false })
    await expect(slackUserBotVerdict(TOKEN, USER)).resolves.toEqual({
      ok: true,
      verdict: 'not_bot',
    })
  })

  it.each(['user_not_found', 'user_not_visible'])('%s: not_found', async error => {
    fake.user(TOKEN, USER, { kind: 'error', error })
    await expect(slackUserBotVerdict(TOKEN, USER)).resolves.toEqual({
      ok: true,
      verdict: 'not_found',
    })
  })

  it('any other Slack error is returned', async () => {
    fake.user(TOKEN, USER, { kind: 'error', error: 'missing_scope' })
    await expect(slackUserBotVerdict(TOKEN, USER)).resolves.toEqual({
      ok: false,
      providerError: 'missing_scope',
    })
  })

  it('no answer within 3000 ms: timeout', async () => {
    fake.user(TOKEN, USER, { kind: 'user', isBot: true, delayMs: 3_500 })
    await expect(slackUserBotVerdict(TOKEN, USER)).resolves.toEqual({
      ok: false,
      providerError: 'timeout',
    })
    expect(fake.usersInfoCalls(USER)).toHaveLength(1)
  })

  it('a network failure is thrown', async () => {
    fake.user(TOKEN, USER, { kind: 'destroy' })
    await expect(slackUserBotVerdict(TOKEN, USER)).rejects.toThrow()
    expect(fake.usersInfoCalls(USER)).toHaveLength(1)
  })
})
