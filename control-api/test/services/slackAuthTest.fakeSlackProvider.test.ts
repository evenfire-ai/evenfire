import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import type { Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { config } from '../../src/config.js'
import {
  slackAuthTest,
  slackBotTokenHeaders,
  slackUsersInfoEmail,
} from '../../src/services/slackAuthTest.js'

// control-api's Slack client against the fake Slack provider of the bot
// identity lane, over HTTP. The fake answers any HTTP method, so the request
// shape is checked on the calls the client makes.

type AppKey = 'A' | 'B'

type FakeAppsConfig = {
  readerOrigin: string
  apps: Record<AppKey, { token: string; signingSecret: string; namespace: string; name: string }>
}

type FakeFixture = {
  workspace: { teamId: string; humanUserId: string; users: Record<string, { email: string }> }
  apps: Record<AppKey, { botUserId: string; scopes: string[] }>
}

type FakeProvider = {
  serve(fixture: FakeFixture, apps: FakeAppsConfig, port: number): Server
  validateAppsConfig(apps: FakeAppsConfig): FakeAppsConfig
}

const require = createRequire(import.meta.url)
const provider = require('../../../scripts/e2e/fake-slack-provider/server.cjs') as FakeProvider
const fixture = require('../../../scripts/e2e/fake-slack-provider/envelopes.json') as FakeFixture

const EMAIL_SCOPE = 'users:read.email'
const HUMAN = fixture.workspace.humanUserId
const HUMAN_EMAIL = fixture.workspace.users[HUMAN].email
const TEAM_ID = fixture.workspace.teamId

function fakeApp(key: AppKey) {
  const id = key.toLowerCase()
  return {
    token: `xoxb-fake-${id}-${randomBytes(8).toString('hex')}`,
    signingSecret: randomBytes(16).toString('hex'),
    namespace: 'channels',
    name: `lane-slack-${id}`,
  }
}

describe('the Slack client against the fake Slack provider', () => {
  let previousRoot: string
  let listener: Server | null
  let fetchSpy: MockInstance<typeof fetch>

  beforeEach(() => {
    previousRoot = config.workflowApprovalSlackApiRoot
    listener = null
    // No mock implementation: the spy records each call and the real fetch runs.
    fetchSpy = vi.spyOn(globalThis, 'fetch')
  })

  afterEach(async () => {
    fetchSpy.mockRestore()
    config.workflowApprovalSlackApiRoot = previousRoot
    const open = listener
    if (open) {
      await new Promise<void>((resolve, reject) => {
        open.close(err => (err ? reject(err) : resolve()))
      })
    }
  })

  /** Serves `served` on a free port and points control-api's Slack root at it. */
  async function startProvider(served: FakeFixture) {
    const apps = provider.validateAppsConfig({
      readerOrigin: 'http://reader.example.test',
      apps: { A: fakeApp('A'), B: fakeApp('B') },
    })
    const server = provider.serve(served, apps, 0)
    listener = server
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve)
      server.once('error', reject)
    })
    const { address, port } = server.address() as AddressInfo
    const root = `http://${address}:${port}/api`
    config.workflowApprovalSlackApiRoot = root
    return { root, token: apps.apps.A.token }
  }

  function recordedCalls(): string[] {
    return fetchSpy.mock.calls.map(([input, init]) => `${init?.method} ${String(input)}`)
  }

  it('reads the bot identity with POST auth.test and the email with GET users.info', async () => {
    const { root, token } = await startProvider(fixture)

    const auth = await slackAuthTest(token)
    expect(auth).toEqual({
      ok: true,
      userId: fixture.apps.A.botUserId,
      teamId: TEAM_ID,
      scopes: fixture.apps.A.scopes,
    })
    expect(fixture.apps.A.scopes).toContain(EMAIL_SCOPE)

    await expect(slackUsersInfoEmail(token, HUMAN)).resolves.toEqual({
      ok: true,
      email: HUMAN_EMAIL,
      teamId: TEAM_ID,
      isGuest: false,
      isBot: false,
      isDeactivated: false,
    })

    expect(recordedCalls()).toEqual([
      `POST ${root}/auth.test`,
      `GET ${root}/users.info?user=${HUMAN}`,
    ])
  })

  it('gives no email, and still the team, for an app without users:read.email', async () => {
    const narrowed = structuredClone(fixture)
    narrowed.apps.A.scopes = narrowed.apps.A.scopes.filter(scope => scope !== EMAIL_SCOPE)
    const { token } = await startProvider(narrowed)

    await expect(slackUsersInfoEmail(token, HUMAN)).resolves.toEqual({
      ok: true,
      email: null,
      teamId: TEAM_ID,
      isGuest: false,
      isBot: false,
      isDeactivated: false,
    })
  })

  it("gives Slack's invalid_auth for a token the workspace does not know", async () => {
    await startProvider(fixture)
    const unknownToken = `xoxb-fake-unknown-${randomBytes(8).toString('hex')}`

    const refused = {
      ok: false,
      providerError: 'invalid_auth',
      httpStatus: 200,
      retryAfterSeconds: null,
    }
    await expect(slackAuthTest(unknownToken)).resolves.toEqual(refused)
    await expect(slackUsersInfoEmail(unknownToken, HUMAN)).resolves.toEqual(refused)
  })

  it('a token the header layer refuses answers invalid_token_format and no request is sent', async () => {
    const { root, token } = await startProvider(fixture)
    const refusedToken = `${['xoxb', 'fixture', 'header-refused-marker'].join('-')}\n${'more'}`

    await expect(slackAuthTest(refusedToken)).resolves.toEqual({
      ok: false,
      providerError: 'invalid_token_format',
      httpStatus: null,
      retryAfterSeconds: null,
    })
    // Negative: no request was sent for the refused token.
    expect(recordedCalls()).toEqual([])
    expect(JSON.stringify(recordedCalls())).not.toContain('header-refused-marker')

    // Witness: a well-formed token reaches the provider in the same test.
    await expect(slackAuthTest(token)).resolves.toMatchObject({ ok: true })
    expect(recordedCalls()).toEqual([`POST ${root}/auth.test`])
  })

  it('slackBotTokenHeaders refuses what the header layer refuses and nothing else', () => {
    const refusedToken = `${['xoxb', 'fixture', 'inner-line-break'].join('-')}\n${'more'}`
    expect(slackBotTokenHeaders(refusedToken)).toEqual({
      ok: false,
      providerError: 'invalid_token_format',
    })

    const cleanToken = ['xoxb', 'fixture', 'clean-value'].join('-')
    const clean = slackBotTokenHeaders(cleanToken)
    expect(clean.ok).toBe(true)
    if (!clean.ok) return
    expect(clean.headers.get('Content-Type')).toBe('application/json')
    expect(clean.headers.get('Authorization')).toBe(`Bearer ${cleanToken}`)

    // A final line break is HTTP whitespace the header layer strips: the token
    // is accepted and the bearer header carries it without the line break.
    const finalLineBreakToken = `${['xoxb', 'fixture', 'final-line-break'].join('-')}\n`
    const accepted = slackBotTokenHeaders(finalLineBreakToken)
    expect(accepted.ok).toBe(true)
    if (!accepted.ok) return
    expect(accepted.headers.get('Authorization')).toBe(`Bearer ${finalLineBreakToken.trimEnd()}`)
  })
})
