import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../../../src/app.js'
import { config } from '../../../src/config.js'
import { type FakeSlackWebApi, startFakeSlackWebApi } from '../../helpers/fakeSlackWebApi.js'
import {
  BOT_A,
  BOT_B,
  DM_CHANNEL,
  type SlackApp,
  nextTs,
  seedSlackApp,
  slackMessage,
  verifiedBody,
  verifySlackEvent,
} from '../../helpers/slackVerifyHarness.js'
import { MockGateway } from '../../mockGateway.js'

// C6 S11, control-api part (X3, X17): a reader of the base sends no
// `opensThread`, and its answer stays the base answer, carrying the stored
// `replyOnlyWhenMentioned`; a non-boolean `opensThread` is refused. No request
// here may reach the database: the pool fails the test if it is queried.

const dbState = vi.hoisted(() => ({ queries: [] as string[] }))

vi.mock('../../../src/db.js', () => ({
  pool: {
    query: vi.fn(async (text: string) => {
      dbState.queries.push(text)
      throw new Error('the verify route must not query the database in this test')
    }),
  },
}))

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

describe('verify-signature without opensThread answers as the base (S11, X17)', () => {
  let gateway: MockGateway
  let app: ReturnType<typeof createApp>

  beforeEach(() => {
    fake.reset()
    dbState.queries.length = 0
    gateway = new MockGateway('channels')
    app = createApp(gateway as never)
  })

  async function appWith(settings: { replyInThreads?: boolean; replyOnlyWhenMentioned?: boolean }) {
    return seedSlackApp(gateway, fake, 'slack-a', BOT_A, settings)
  }

  // A person's message naming A and B in a thread under a post by A: with
  // `opensThread` it would insert, read the state and call users.info.
  function addressingMessage() {
    const root = nextTs()
    return slackMessage({
      ts: nextTs(),
      threadTs: root,
      text: `<@${BOT_A}> and <@${BOT_B}> please look`,
      parentUserId: BOT_A,
    })
  }

  it.each([
    { name: 'stored true', settings: { replyInThreads: true, replyOnlyWhenMentioned: true } },
    { name: 'stored false', settings: { replyInThreads: false, replyOnlyWhenMentioned: false } },
  ])(
    'botIdentity required, $name: the base body with botUserId, no statement',
    async ({ settings }) => {
      const slackApp: SlackApp = await appWith(settings)
      const response = await verifySlackEvent(app, slackApp, addressingMessage())
      expect(response.status).toBe(200)
      expect(response.body).toEqual({ ...verifiedBody(slackApp, settings), botUserId: BOT_A })
      expect(response.body).not.toHaveProperty('threadState')
      // Liveness: the route read A's id, the step right before participation.
      expect(fake.authTestCalls()).toHaveLength(1)
      expect(fake.usersInfoCalls()).toHaveLength(0)
      expect(dbState.queries).toEqual([])
    }
  )

  it.each([
    { name: 'stored true', settings: { replyInThreads: true, replyOnlyWhenMentioned: true } },
    { name: 'stored false', settings: { replyInThreads: true, replyOnlyWhenMentioned: false } },
  ])(
    'botIdentity not_required, $name: the base body, no Slack call, no statement',
    async ({ settings }) => {
      const slackApp = await appWith(settings)
      const response = await verifySlackEvent(app, slackApp, addressingMessage(), {
        botIdentity: 'not_required',
      })
      expect(response.status).toBe(200)
      expect(response.body).toEqual(verifiedBody(slackApp, settings))
      expect(fake.requests).toHaveLength(0)
      expect(dbState.queries).toEqual([])
    }
  )

  it.each([
    { name: 'the string "true"', value: 'true' },
    { name: 'a number', value: 1 },
    { name: 'null', value: null },
    { name: 'an object', value: { value: true } },
  ])('a non-boolean opensThread ($name) is 400 invalid_signature_payload', async ({ value }) => {
    const slackApp = await appWith({ replyInThreads: true, replyOnlyWhenMentioned: true })
    const payload = addressingMessage()
    const refused = await verifySlackEvent(app, slackApp, payload, { opensThread: value })
    expect(refused.status).toBe(400)
    expect(refused.body).toEqual({ error: 'invalid_signature_payload' })
    expect(fake.requests).toHaveLength(0)
    // Liveness: the same signed request without the field is accepted.
    const accepted = await verifySlackEvent(app, slackApp, payload)
    expect(accepted.status).toBe(200)
    expect(dbState.queries).toEqual([])
  })

  it.each([
    {
      name: 'a one-to-one DM',
      payload: () => slackMessage({ ts: nextTs(), text: `<@${BOT_A}> hello`, channel: DM_CHANNEL }),
    },
    {
      name: 'a bot post',
      payload: () =>
        slackMessage({ ts: nextTs(), text: `<@${BOT_A}> hello`, botId: 'B0FIXTURE02' }),
    },
    {
      name: 'a channel join',
      payload: () => slackMessage({ ts: nextTs(), text: 'joined', subtype: 'channel_join' }),
    },
  ])('opensThread on $name answers none with no statement', async ({ payload }) => {
    const slackApp = await appWith({ replyInThreads: true, replyOnlyWhenMentioned: true })
    const required = await verifySlackEvent(app, slackApp, payload(), { opensThread: true })
    expect(required.status).toBe(200)
    expect(required.body).toEqual({
      ...verifiedBody(slackApp),
      botUserId: BOT_A,
      threadState: 'none',
    })
    const notRequired = await verifySlackEvent(app, slackApp, payload(), {
      opensThread: true,
      botIdentity: 'not_required',
    })
    expect(notRequired.status).toBe(200)
    expect(notRequired.body).toEqual({ ...verifiedBody(slackApp), threadState: 'none' })
    // Liveness: the required call read A's id; the not_required one did not.
    expect(fake.authTestCalls()).toHaveLength(1)
    expect(dbState.queries).toEqual([])
  })
})
