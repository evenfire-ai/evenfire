import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { config } from '../src/config.js'
import { slackEmailPermissionForOpeningLogger } from '../src/services/slackEmailPermissionForOpening.js'
import { channelSaveCluster } from './helpers/channelSaveCluster.js'
import {
  type FakeAuthTestAnswer,
  type FakeSlackAuthTest,
  startFakeSlackAuthTest,
} from './helpers/fakeSlackAuthTest.js'
import { fakeSlackChannelCluster } from './helpers/fakeSlackChannelCluster.js'

/**
 * A save that opens a Slack channel to everyone is stored only when Slack
 * answers that the channel's bot token has `users:read.email`. The saves go
 * through the real route and the real `auth.test` client, against a local fake
 * of Slack; the database is replaced and records the grants.
 */
const state = vi.hoisted(() => ({
  grants: [] as unknown[],
  /** Runs once, after Slack answered and before the save goes on. */
  afterSlackAnswer: null as (() => void) | null,
}))

vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  withTransaction: async (work: (db: unknown) => Promise<unknown>) =>
    work({ query: async () => ({ rows: [], rowCount: 0 }) }),
}))
vi.mock('../src/services/directory/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/directory/index.js')>()),
  grantAgentAdditively: async (...args: unknown[]) => {
    state.grants.push(args)
    return { usersGranted: 1, teamsGranted: 0 }
  },
}))
vi.mock('../src/services/slackAuthTest.js', async importOriginal => {
  const original = await importOriginal<typeof import('../src/services/slackAuthTest.js')>()
  return {
    ...original,
    slackAuthTest: async (botToken: string) => {
      const answer = await original.slackAuthTest(botToken)
      const run = state.afterSlackAnswer
      state.afterSlackAnswer = null
      run?.()
      return answer
    },
  }
})

const SECRET = 'cc-support-credentials'
const REF = { credentialsSecretRef: { name: SECRET } }
const LIST = { mode: 'members', users: [], teams: [] }
const EVERYONE = { mode: 'workspace', users: [], teams: [] }
const SLACK = { slackSettings: { botHandle: 'Evenfire' } }
const REPLY_FLAGS = { slackSettings: { replyInThreads: true } }
const TELEGRAM = { telegramSettings: { botHandle: '@evenfire_bot' } }
const TEAMS = {
  teamsSettings: {
    appName: 'Evenfire',
    appId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82',
    tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
  },
}
const SCOPE_REQUIRED = {
  code: 'slack_email_permission_required',
  error:
    'The channel was not saved: its Slack app does not have the users:read.email permission, so it cannot be set to "Everyone in Evenfire". Add the permission, reinstall the app and save the bot token again. In a workspace your company does not administer, choose "Only selected members and teams".',
}
const CHECK_UNAVAILABLE = {
  code: 'slack_email_permission_check_unavailable',
  error:
    'control-api could not check that the Slack app of this channel has the users:read.email permission: Slack gave no usable answer, or control-api could not read the credentials Secret of this channel. This request saved nothing. Try again.',
}
const TOKEN_REQUIRED = {
  error: 'credentials["slack-bot-token"] is required for this CommunicationChannel provider',
  code: 'channel_credential_required',
  params: { key: 'slack-bot-token' },
}
const TOKEN_REVOKED = {
  code: 'slack_bot_token_rejected',
  error: "Slack rejected this channel's bot token: token_revoked.",
  providerError: 'token_revoked',
}

type Spec = Record<string, unknown>
type Scopes = 'granted' | 'absent' | 'no header'

let fake: FakeSlackAuthTest
let previousSlackApiRoot: string
let cluster: ReturnType<typeof channelSaveCluster>
let token: string
let warn: ReturnType<typeof vi.spyOn>

const base64 = (value: string) => Buffer.from(value, 'utf8').toString('base64')
const askedTokens = () => fake.requests.map(entry => entry.token)

/** The `auth.test` answer of an app with, without or without any word on the scope. */
function slackAnswer(scopes: Scopes, userId = 'U0FIXTURE1'): FakeAuthTestAnswer {
  const headers: Record<Scopes, Record<string, string>> = {
    granted: { 'x-oauth-scopes': 'chat:write,users:read,users:read.email' },
    absent: { 'x-oauth-scopes': 'chat:write,users:read' },
    'no header': {},
  }
  return {
    kind: 'json',
    status: 200,
    headers: headers[scopes],
    body: { ok: true, team_id: 'T0FIXTURE1', user_id: userId, bot_id: 'BFIXTURE01' },
  }
}
const slackError = (error: string): FakeAuthTestAnswer => ({
  kind: 'json',
  status: 200,
  body: { ok: false, error },
})

function create(name: string, spec: Spec, credentials?: Record<string, string>) {
  return request(cluster.app())
    .post('/admin/communication-channels')
    .send({ metadata: { name }, spec, ...(credentials ? { credentials } : {}) })
}
const slackCredentials = (botToken: string) => ({
  'slack-bot-token': botToken,
  'slack-signing-secret': 'fixture-signing',
})

/** Stores the channel `support` with this spec, over a Secret that holds `token`. */
async function store(spec: Spec): Promise<void> {
  fake.answer(token, slackAnswer('granted'))
  const seed = { hostRef: 'agent-a', access: LIST, ...REPLY_FLAGS }
  expect((await create('support', seed, slackCredentials(token))).status).toBe(201)
  cluster.setSpec('support', { hostRef: 'agent-a', ...REF, ...spec })
  forgetCalls()
}
function forgetCalls(): void {
  fake.requests.length = 0
  cluster.calls.length = 0
  state.grants = []
}

/** A PUT that leaves the channel open, sent by a page that read the stored one. */
function open(spec: Spec, hostRef = 'agent-a') {
  const stored = cluster.spec('support') as { hostRef: string; access: Spec } | undefined
  return request(cluster.app())
    .put('/admin/communication-channels/support')
    .send({
      spec: { hostRef, ...spec },
      accessChange: {
        base: { hostRef: stored?.hostRef ?? 'agent-a', ...(stored?.access ?? LIST) },
        access: { mode: 'workspace' },
      },
    })
}

/** Refused before the write: no grant, and Kubernetes saw no write at all. */
function expectNothingWritten(storedSpec: Spec | undefined): void {
  expect(state.grants).toEqual([])
  expect(cluster.calls.filter(call => !call.startsWith('get '))).toEqual([])
  expect(cluster.spec('support')).toEqual(storedSpec)
}

beforeAll(async () => {
  fake = await startFakeSlackAuthTest()
  previousSlackApiRoot = config.workflowApprovalSlackApiRoot
  config.workflowApprovalSlackApiRoot = fake.baseUrl
})
afterAll(async () => {
  config.workflowApprovalSlackApiRoot = previousSlackApiRoot
  await fake.close()
})
beforeEach(() => {
  fake.reset()
  state.grants = []
  state.afterSlackAnswer = null
  token = `fixture-${randomUUID()}`
  cluster = channelSaveCluster()
  cluster.addHost('agent-a', 'context-a')
  cluster.addHost('agent-b', 'context-b')
  warn = vi.spyOn(slackEmailPermissionForOpeningLogger, 'warn')
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('a spec PUT that leaves a channel open to everyone', () => {
  const CLOSED = { access: LIST }
  const OPENED = { access: EVERYONE }

  // `calls` counts every auth.test of the save. Turning Slack on makes two: the
  // check of one Slack app per channel asks for the same token first.
  it.each<{
    row: string
    stored: Spec
    next: Spec
    hostRef?: string
    scopes: Scopes
    calls: number
    refused?: true
    grants?: number
  }>([
    {
      row: 'opens a Slack channel whose app has the permission',
      stored: { ...CLOSED, ...SLACK },
      next: SLACK,
      scopes: 'granted',
      calls: 1,
      grants: 1,
    },
    {
      row: 'does not open a Slack channel whose app lacks it',
      stored: { ...CLOSED, ...SLACK },
      next: SLACK,
      scopes: 'absent',
      calls: 1,
      refused: true,
    },
    {
      row: 'does not open a Slack channel when Slack sends no scopes header',
      stored: { ...CLOSED, ...SLACK },
      next: SLACK,
      scopes: 'no header',
      calls: 1,
      refused: true,
    },
    {
      row: 'saves a Slack channel that is already open on the same agent',
      stored: { ...OPENED, ...SLACK },
      next: { slackSettings: { botHandle: 'Renamed' } },
      scopes: 'absent',
      calls: 0,
      grants: 0,
    },
    {
      row: 'does not move an open Slack channel to another agent without it',
      stored: { ...OPENED, ...SLACK },
      next: SLACK,
      hostRef: 'agent-b',
      scopes: 'absent',
      calls: 1,
      refused: true,
    },
    {
      row: 'moves an open Slack channel to another agent with it',
      stored: { ...OPENED, ...SLACK },
      next: SLACK,
      hostRef: 'agent-b',
      scopes: 'granted',
      calls: 1,
      grants: 1,
    },
    {
      row: 'does not turn Slack on in an open Telegram channel without it',
      stored: { ...OPENED, ...TELEGRAM },
      next: { ...TELEGRAM, ...SLACK },
      scopes: 'absent',
      calls: 2,
      refused: true,
    },
    {
      row: 'does not turn Slack on in an open Teams channel without it',
      stored: { ...OPENED, ...TEAMS },
      next: { ...TEAMS, ...SLACK },
      scopes: 'absent',
      calls: 2,
      refused: true,
    },
    {
      row: 'opens a channel whose Slack has only reply flags',
      stored: { ...CLOSED, ...REPLY_FLAGS },
      next: REPLY_FLAGS,
      scopes: 'absent',
      calls: 0,
      grants: 1,
    },
    {
      row: 'does not add a bot handle to an open channel with only reply flags',
      stored: { ...OPENED, ...REPLY_FLAGS },
      next: SLACK,
      scopes: 'absent',
      calls: 1,
      refused: true,
    },
    {
      row: 'removes Slack and opens the rest',
      stored: { ...CLOSED, ...TELEGRAM, ...SLACK },
      next: TELEGRAM,
      scopes: 'absent',
      calls: 0,
      grants: 1,
    },
    {
      row: 'opens a Telegram channel',
      stored: { ...CLOSED, ...TELEGRAM },
      next: TELEGRAM,
      scopes: 'absent',
      calls: 0,
      grants: 1,
    },
    {
      row: 'opens a Teams channel',
      stored: { ...CLOSED, ...TEAMS },
      next: TEAMS,
      scopes: 'absent',
      calls: 0,
      grants: 1,
    },
  ])('$row', async ({ stored, next, hostRef = 'agent-a', scopes, calls, refused, grants }) => {
    await store(stored)
    const before = cluster.spec('support')
    fake.answer(token, slackAnswer(scopes))

    const res = await open(next, hostRef)
    expect(askedTokens()).toEqual(Array(calls).fill(token))
    if (refused) {
      expect({ status: res.status, body: res.body }).toEqual({ status: 409, body: SCOPE_REQUIRED })
      expectNothingWritten(before)
      return
    }
    expect(res.status).toBe(200)
    expect(cluster.spec('support')).toEqual({ hostRef, ...REF, ...next, access: EVERYONE })
    expect(state.grants).toHaveLength(grants!)
  })

  it('saves a Slack channel limited to a list without asking', async () => {
    await store({ access: LIST, ...SLACK })
    const res = await request(cluster.app())
      .put('/admin/communication-channels/support')
      .send({
        spec: { hostRef: 'agent-a', slackSettings: { botHandle: 'Renamed' } },
        accessChange: {},
      })
    expect(res.status).toBe(200)
    expect(cluster.spec('support')).toMatchObject({
      access: LIST,
      slackSettings: { botHandle: 'Renamed' },
    })
    expect(askedTokens()).toEqual([])
  })
})

describe('a spec PUT that opens a Slack channel, when the permission is not known', () => {
  const STORED = { access: LIST, ...SLACK }

  it.each([
    [
      'the Secret does not exist',
      async () => cluster.addChannel('support', { hostRef: 'agent-a', ...STORED }),
    ],
    [
      'the Secret has no bot token',
      async () => {
        await store(STORED)
        delete cluster.secret(SECRET)!['slack-bot-token']
      },
    ],
  ])('names the missing credential when %s', async (_case, prepare) => {
    await prepare()
    const before = cluster.spec('support')
    const res = await open(SLACK)
    expect({ status: res.status, body: res.body }).toEqual({ status: 400, body: TOKEN_REQUIRED })
    expectNothingWritten(before)
    expect(askedTokens()).toEqual([])
  })

  it.each<[string, FakeAuthTestAnswer, number, object, string]>([
    [
      'rejects the token',
      slackError('token_revoked'),
      400,
      TOKEN_REVOKED,
      'slack_email_permission_check_token_rejected',
    ],
    [
      'limits the rate',
      slackError('ratelimited'),
      503,
      CHECK_UNAVAILABLE,
      'slack_email_permission_check_slack_unavailable',
    ],
    [
      'answers 500',
      { kind: 'json', status: 500, body: {} },
      503,
      CHECK_UNAVAILABLE,
      'slack_email_permission_check_slack_unavailable',
    ],
    [
      'does not answer in time',
      { kind: 'hang' },
      503,
      CHECK_UNAVAILABLE,
      'slack_email_permission_check_slack_unavailable',
    ],
  ])('stores nothing when Slack %s', async (_case, answer, status, body, event) => {
    await store(STORED)
    const before = cluster.spec('support')
    fake.answer(token, answer)
    const res = await open(SLACK)
    expect({ status: res.status, body: res.body }).toEqual({ status, body })
    expect(askedTokens()).toEqual([token])
    expectNothingWritten(before)
    expect(warn.mock.calls.map(([fields]) => (fields as { event: string }).event)).toEqual([event])
    expect(JSON.stringify(warn.mock.calls)).not.toContain(token)
  })

  it('stores nothing when Slack cannot be reached, and logs only the class of the error', async () => {
    await store(STORED)
    const before = cluster.spec('support')
    const failingFetch = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new TypeError(`fetch failed for ${token}`))
    const res = await open(SLACK)
    expect(failingFetch).toHaveBeenCalledOnce()
    expect({ status: res.status, body: res.body }).toEqual({ status: 503, body: CHECK_UNAVAILABLE })
    expectNothingWritten(before)
    expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
      {
        event: 'slack_email_permission_check_slack_unavailable',
        channel: 'channels/support',
        providerError: 'network_error',
        errorName: 'TypeError',
      },
    ])
  })

  /** This cluster can refuse the read of a Secret. */
  function clusterWithUnreadableSecret(spec: Spec) {
    const refusing = fakeSlackChannelCluster()
    refusing.addSlackSecret(SECRET, token)
    refusing.addChannel('support', { hostRef: 'agent-a', ...REF, ...spec })
    refusing.gateway.getSecret.mockRejectedValue(
      Object.assign(new Error(`cannot read ${SECRET}`), { code: 403 })
    )
    const put = (body: object) =>
      request(refusing.app()).put('/admin/communication-channels/support').send(body)
    return { ...refusing, put }
  }
  const OPEN_BODY = {
    spec: { hostRef: 'agent-a', ...SLACK },
    accessChange: { base: { hostRef: 'agent-a', ...LIST }, access: { mode: 'workspace' } },
  }

  it('stores nothing when the Secret cannot be read', async () => {
    const refusing = clusterWithUnreadableSecret(STORED)
    const res = await refusing.put(OPEN_BODY)
    expect(refusing.gateway.getSecret).toHaveBeenCalledOnce()
    expect({ status: res.status, body: res.body }).toEqual({ status: 503, body: CHECK_UNAVAILABLE })
    expect(refusing.gateway.updateResource).not.toHaveBeenCalled()
    expect(state.grants).toEqual([])
    expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
      {
        event: 'slack_email_permission_check_secret_unreadable',
        channel: 'channels/support',
        errorName: 'Error',
        status: 403,
      },
    ])
  })

  it('keeps the answer of an earlier check that could not read the Secret', async () => {
    const refusing = clusterWithUnreadableSecret({ access: LIST, ...TELEGRAM })
    const res = await refusing.put({
      ...OPEN_BODY,
      spec: { hostRef: 'agent-a', ...TELEGRAM, ...SLACK },
    })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain(`Cannot read the credentials Secret "${SECRET}"`)
    expect(refusing.gateway.updateResource).not.toHaveBeenCalled()
    expect(state.grants).toEqual([])
  })
})

describe('a spec PUT that opens a Slack channel while something else changes', () => {
  const STORED = { access: LIST, ...SLACK }

  it('answers 404 for a missing channel without asking Slack', async () => {
    const res = await open(SLACK)
    expect(res.status).toBe(404)
    expect(cluster.calls).toContain('get support')
    expect(askedTokens()).toEqual([])
    expect(state.grants).toEqual([])
  })

  it('refuses the write when the channel changed while Slack was answering', async () => {
    await store(STORED)
    const changed = { hostRef: 'agent-a', ...REF, ...STORED, displayName: 'Changed' }
    state.afterSlackAnswer = () => cluster.setSpec('support', changed)
    const res = await open(SLACK)
    expect(askedTokens()).toEqual([token])
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'conflict', reason: 'resource_changed' })
    expect(cluster.spec('support')).toEqual(changed)
  })

  it('opens with a token that replaced the checked one after the check (known gap)', async () => {
    await store(STORED)
    const replacement = `fixture-${randomUUID()}`
    fake.answer(replacement, slackAnswer('absent'))
    state.afterSlackAnswer = () => {
      cluster.secret(SECRET)!['slack-bot-token'] = base64(replacement)
    }
    const res = await open(SLACK)
    expect(res.status).toBe(200)
    expect(askedTokens()).toEqual([token])
    expect(cluster.secret(SECRET)!['slack-bot-token']).toBe(base64(replacement))
    expect(cluster.spec('support')).toMatchObject({ access: { mode: 'workspace' } })
  })

  it('names the shared Slack app before the missing permission', async () => {
    await store(STORED)
    const peer = `fixture-${randomUUID()}`
    fake.answer(peer, slackAnswer('absent', 'U0PEER0001'))
    const peerSpec = { hostRef: 'agent-a', access: LIST, ...SLACK }
    expect((await create('peer', peerSpec, slackCredentials(peer))).status).toBe(201)
    // Without a stored reference the save starts using the Secret, so both checks run.
    cluster.setSpec('support', { hostRef: 'agent-a', ...STORED })
    forgetCalls()
    const before = cluster.spec('support')
    fake.answer(token, slackAnswer('absent', 'U0PEER0001'))
    const shared = await open(SLACK)
    expect(shared.status).toBe(409)
    expect(shared.body.code).toBe('slack_app_shared')
    expectNothingWritten(before)

    fake.answer(token, slackAnswer('absent'))
    const alone = await open(SLACK)
    expect(alone.body).toEqual(SCOPE_REQUIRED)
  })
})

describe('the create of a channel open to everyone', () => {
  const OPEN_SLACK = { hostRef: 'agent-a', access: EVERYONE, ...SLACK }

  it('creates a Slack channel whose app has the permission', async () => {
    fake.answer(token, slackAnswer('granted'))
    const res = await create('support', OPEN_SLACK, slackCredentials(token))
    expect(res.status).toBe(201)
    // One call for the check of one Slack app per channel, one for the permission.
    expect(askedTokens()).toEqual([token, token])
    expect(cluster.spec('support')).toEqual({ ...OPEN_SLACK, ...REF })
    expect(cluster.secret(SECRET)!['slack-bot-token']).toBe(base64(token))
    expect(state.grants).toHaveLength(1)
  })

  it('leaves no Secret, no grant and no channel when the app lacks it', async () => {
    fake.answer(token, slackAnswer('absent'))
    const res = await create('support', OPEN_SLACK, slackCredentials(token))
    expect({ status: res.status, body: res.body }).toEqual({ status: 409, body: SCOPE_REQUIRED })
    expect(askedTokens()).toEqual([token, token])
    expectNothingWritten(undefined)
    expect(cluster.secret(SECRET)).toBeUndefined()
  })

  it.each<[string, Spec, Record<string, string>, number]>([
    ['Teams', { access: EVERYONE, ...TEAMS }, { 'teams-app-password': 'fixture-password' }, 0],
    ['Telegram', { access: EVERYONE, ...TELEGRAM }, { 'telegram-bot-token': 'fixture-bot' }, 0],
    // The one call is the check of one Slack app per channel.
    ['Slack limited to a list', { access: LIST, ...SLACK }, {}, 1],
  ])('does not check the permission for %s', async (_case, spec, credentials, calls) => {
    fake.answer(token, slackAnswer('absent'))
    const sent = Object.keys(credentials).length > 0 ? credentials : slackCredentials(token)
    const res = await create('support', { hostRef: 'agent-a', ...spec }, sent)
    expect(res.status).toBe(201)
    expect(cluster.spec('support')).toEqual({ hostRef: 'agent-a', ...spec, ...REF })
    expect(askedTokens()).toEqual(Array(calls).fill(token))
  })

  it('names the shared Slack app before the missing permission', async () => {
    const peer = `fixture-${randomUUID()}`
    fake.answer(peer, slackAnswer('absent'))
    const peerSpec = { hostRef: 'agent-a', access: LIST, ...SLACK }
    expect((await create('peer', peerSpec, slackCredentials(peer))).status).toBe(201)
    forgetCalls()
    fake.answer(token, slackAnswer('absent'))
    const res = await create('support', OPEN_SLACK, slackCredentials(token))
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('slack_app_shared')
    expectNothingWritten(undefined)
  })

  it('checks the token of a left-over Secret when the request sends no credentials', async () => {
    await store({ access: LIST, ...SLACK })
    // The channel goes away and the removal of its Secret fails.
    cluster.on('deleteSecret', 'before', () => {
      throw new Error('the Secret was not deleted')
    })
    await request(cluster.app()).delete('/admin/communication-channels/support')
    expect(cluster.spec('support')).toBeUndefined()
    expect(cluster.secret(SECRET)!['slack-bot-token']).toBe(base64(token))
    forgetCalls()

    fake.answer(token, slackAnswer('absent'))
    const refused = await create('support', { ...OPEN_SLACK, ...REF })
    expect({ status: refused.status, body: refused.body }).toEqual({
      status: 409,
      body: SCOPE_REQUIRED,
    })
    expectNothingWritten(undefined)

    forgetCalls()
    fake.answer(token, slackAnswer('granted'))
    expect((await create('support', { ...OPEN_SLACK, ...REF })).status).toBe(201)
    expect(askedTokens()).toEqual([token, token])
    expect(cluster.spec('support')).toEqual({ ...OPEN_SLACK, ...REF })
    expect(state.grants).toHaveLength(1)
  })
})
