import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiException } from '@kubernetes/client-node'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { config } from '../../src/config.js'
import type { K8sGateway } from '../../src/k8s.js'
import {
  runSlackSharedWorkspaceStartupCheck,
  slackSharedWorkspaceLogger,
} from '../../src/services/slackSharedWorkspaceCheck.js'
import { type FakeSlackAuthTest, startFakeSlackAuthTest } from '../helpers/fakeSlackAuthTest.js'
import {
  fakeSlackChannelCluster,
  fixtureBotToken,
  slackSpec,
} from '../helpers/fakeSlackChannelCluster.js'

const T1 = 'T0FIXTURE1'
const T2 = 'T0FIXTURE2'

let fake: FakeSlackAuthTest
let previousSlackApiRoot: string
let info: ReturnType<typeof vi.spyOn>
let error: ReturnType<typeof vi.spyOn>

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
  info = vi.spyOn(slackSharedWorkspaceLogger, 'info')
  error = vi.spyOn(slackSharedWorkspaceLogger, 'error')
})

afterEach(() => {
  vi.restoreAllMocks()
})

type Channel = {
  name: string
  flag: boolean
  workspace: string | null
  onlyReplyFlags?: boolean
  storedWorkspace?: string
  /** The workspace of an entry in the channel's old Slack list. */
  listWorkspace?: string
  /**
   * The Slack app (bot token) of the channel. Channels with the same `bot`
   * store the same bot token; by default every channel is its own app.
   */
  bot?: string
}

/** A bot user id per app label, as `auth.test` returns it. */
function botUserId(bot: string): string {
  return `U0${bot.toUpperCase().replace(/[^A-Z0-9]/g, '')}BOT`
}

function cluster(channels: Channel[]) {
  const c = fakeSlackChannelCluster()
  const tokens: string[] = []
  const tokenOfBot = new Map<string, string>()
  for (const channel of channels) {
    const bot = channel.bot ?? channel.name
    const token = tokenOfBot.get(bot) ?? fixtureBotToken(bot)
    if (!tokenOfBot.has(bot)) {
      tokenOfBot.set(bot, token)
      tokens.push(token)
    }
    c.addSlackSecret(`${channel.name}-credentials`, token)
    const spec = slackSpec({
      flag: channel.flag,
      secret: `${channel.name}-credentials`,
      onlyReplyFlags: channel.onlyReplyFlags,
    })
    if (channel.storedWorkspace) {
      ;(spec.slackSettings as Record<string, unknown>).workspaceId = channel.storedWorkspace
    }
    if (channel.listWorkspace) {
      spec.slack = [
        { workspaceId: channel.listWorkspace, channelId: 'D0FIXTURE', userIds: ['U0FIXTURE'] },
      ]
    }
    c.addChannel(channel.name, spec)
    if (channel.workspace) {
      fake.identity(token, channel.workspace, botUserId(bot))
    } else {
      fake.answer(token, { kind: 'json', status: 200, body: { ok: false, error: 'invalid_auth' } })
    }
  }
  return { gateway: c.gateway, tokens }
}

function errorEvents(): Array<Record<string, unknown>> {
  return error.mock.calls.map(call => call[0] as Record<string, unknown>)
}

function infoEvents(): Array<Record<string, unknown>> {
  return info.mock.calls.map(call => call[0] as Record<string, unknown>)
}

const HEADER_MARKER = 'fixture-audit-id-header-marker'
const BODY_MARKER = 'fixture-status-body-marker'

/**
 * A real @kubernetes/client-node ApiException: its `.message` embeds the whole
 * Status body and every response header. The body's own `message` is the text
 * `safeErrorLogMessage` may keep, so the body marker sits in another field.
 */
function apiException(code: number, reason: string): ApiException<unknown> {
  return new ApiException(
    code,
    reason,
    {
      kind: 'Status',
      apiVersion: 'v1',
      status: 'Failure',
      message: `fixture ${reason}`,
      reason,
      details: { causes: [{ message: BODY_MARKER }] },
      code,
    },
    { 'audit-id': HEADER_MARKER, 'content-type': 'application/json' }
  )
}

function expectNoApiserverDetail(err: ApiException<unknown>, calls: unknown[][]) {
  // Sanity: the real producer embeds both markers in its message.
  expect(err.message).toContain(HEADER_MARKER)
  expect(err.message).toContain(BODY_MARKER)
  const logged = JSON.stringify(calls)
  expect(logged).not.toContain(HEADER_MARKER)
  expect(logged).not.toContain(BODY_MARKER)
}

function expectNoToken(tokens: string[]) {
  const logged = JSON.stringify([...info.mock.calls, ...error.mock.calls])
  for (const token of tokens) expect(logged).not.toContain(token)
}

/**
 * Points the Slack API root at a listener that answers every request with a
 * 200 and the given raw body, for bodies the JSON fake cannot produce. The
 * listener's URL is built from the port it was given; the root is restored
 * afterwards.
 */
async function withRawSlackAnswer(
  contentType: string,
  body: string,
  run: (requestPaths: string[]) => Promise<void>
): Promise<void> {
  const requestPaths: string[] = []
  const server = createServer((req, res) => {
    requestPaths.push(req.url ?? '')
    req.resume()
    res.writeHead(200, { 'content-type': contentType }).end(body)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const previous = config.workflowApprovalSlackApiRoot
  config.workflowApprovalSlackApiRoot = `http://127.0.0.1:${port}/api`
  try {
    await run(requestPaths)
  } finally {
    config.workflowApprovalSlackApiRoot = previous
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

/**
 * Points the Slack API root at a port that was just listened on and closed,
 * so a request to it fails before Slack answers. The URL is built from the
 * port the closed listener was given; the root is restored afterwards.
 */
async function withClosedSlackPort(run: (root: string) => Promise<void>): Promise<void> {
  const closed = createServer()
  closed.listen(0, '127.0.0.1')
  await once(closed, 'listening')
  const { port } = closed.address() as AddressInfo
  await new Promise<void>(resolve => closed.close(() => resolve()))
  const root = `http://127.0.0.1:${port}/api`
  const previous = config.workflowApprovalSlackApiRoot
  config.workflowApprovalSlackApiRoot = root
  try {
    await run(root)
  } finally {
    config.workflowApprovalSlackApiRoot = previous
  }
}

describe('startup report of the one-Slack-app-per-channel rule', () => {
  it('every channel with the option on: one auth.test per channel, and the pair that shares an app is named', async () => {
    // S14 (R68, R69): the stored replyOnlyWhenMentioned decides nothing; a1 and
    // a2 use two tokens of one Slack app (same bot user), b and c are apps of
    // their own, d is in another workspace.
    const c = fakeSlackChannelCluster()
    const tokens: string[] = []
    for (const [name, workspace, bot] of [
      ['a1', T1, 'U0BOTA00001'],
      ['a2', T1, 'U0BOTA00001'],
      ['b', T1, 'U0BOTB00002'],
      ['c', T1, 'U0BOTC00003'],
      ['d', T2, 'U0BOTD00004'],
    ] as const) {
      const token = fixtureBotToken(name)
      tokens.push(token)
      c.addSlackSecret(`${name}-credentials`, token)
      c.addChannel(name, slackSpec({ flag: true, secret: `${name}-credentials` }))
      fake.identity(token, workspace, bot)
    }

    await runSlackSharedWorkspaceStartupCheck(c.gateway as unknown as K8sGateway)

    // Liveness witness and K-4: exactly one auth.test per channel token.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([...tokens].sort())
    expect(errorEvents()).toEqual([
      {
        event: 'slack_shared_app',
        channels: ['channels/a1', 'channels/a2'],
        workspaces: [T1],
      },
    ])
    expect(infoEvents()).toEqual([
      {
        event: 'slack_shared_workspace_startup_check',
        slackChannels: 5,
        unreadableChannels: 0,
        sharedAppPairs: 1,
        workspaceMismatches: 0,
      },
    ])
    expectNoToken(tokens)
    // No bot user id is logged.
    expect(JSON.stringify([...info.mock.calls, ...error.mock.calls])).not.toContain('U0BOT')
  })

  it('every channel with the option on and distinct apps: one auth.test per channel and no error', async () => {
    const { gateway, tokens } = cluster([
      { name: 'a', flag: true, workspace: T1 },
      { name: 'b', flag: true, workspace: T1 },
    ])

    await runSlackSharedWorkspaceStartupCheck(gateway as unknown as K8sGateway)

    // Liveness witness: both tokens reached Slack.
    expect(fake.requests.map(entry => entry.token).sort()).toEqual([...tokens].sort())
    expect(infoEvents()).toEqual([
      {
        event: 'slack_shared_workspace_startup_check',
        slackChannels: 2,
        unreadableChannels: 0,
        sharedAppPairs: 0,
        workspaceMismatches: 0,
      },
    ])
    expect(error).not.toHaveBeenCalled()
    expectNoToken(tokens)
  })

  it('one token stored by three channels: every pair is named', async () => {
    const { gateway, tokens } = cluster([
      { name: 'a1', flag: true, workspace: T1, bot: 'a' },
      { name: 'a2', flag: false, workspace: T1, bot: 'a' },
      { name: 'a3', flag: true, workspace: T1, bot: 'a' },
      { name: 'b', flag: false, workspace: T1 },
    ])
    expect(tokens).toHaveLength(2)

    await runSlackSharedWorkspaceStartupCheck(gateway as unknown as K8sGateway)

    // Witness: one auth.test per channel, three of them with the shared token.
    expect(fake.requests).toHaveLength(4)
    expect(errorEvents()).toEqual([
      { event: 'slack_shared_app', channels: ['channels/a1', 'channels/a2'], workspaces: [T1] },
      { event: 'slack_shared_app', channels: ['channels/a1', 'channels/a3'], workspaces: [T1] },
      { event: 'slack_shared_app', channels: ['channels/a2', 'channels/a3'], workspaces: [T1] },
    ])
    expect(infoEvents()).toEqual([
      expect.objectContaining({ slackChannels: 4, unreadableChannels: 0, sharedAppPairs: 3 }),
    ])
    expectNoToken(tokens)
  })

  it('an auth.test success without user_id is a failed auth.test with missing_user_id', async () => {
    const c = fakeSlackChannelCluster()
    const token = fixtureBotToken('a')
    c.addSlackSecret('a-credentials', token)
    c.addChannel('a', slackSpec({ flag: false, secret: 'a-credentials' }))
    fake.answer(token, { kind: 'json', status: 200, body: { ok: true, team_id: T1 } })

    await runSlackSharedWorkspaceStartupCheck(c.gateway as unknown as K8sGateway)

    // Witness: the channel's auth.test was called once.
    expect(fake.requests.map(entry => entry.token)).toEqual([token])
    expect(errorEvents()).toEqual([
      {
        event: 'slack_shared_workspace_startup_auth_test_failed',
        channel: 'channels/a',
        providerError: 'missing_user_id',
      },
    ])
    expect(infoEvents()).toEqual([
      {
        event: 'slack_shared_workspace_startup_check',
        slackChannels: 1,
        unreadableChannels: 1,
        sharedAppPairs: 0,
        workspaceMismatches: 0,
      },
    ])
    expectNoToken([token])
  })

  it('a failed auth.test: one error naming the channel, and the info line with the counts', async () => {
    const { gateway, tokens } = cluster([
      { name: 'a', flag: false, workspace: T1 },
      { name: 'broken', flag: true, workspace: null },
    ])

    await runSlackSharedWorkspaceStartupCheck(gateway as unknown as K8sGateway)

    expect(fake.requests).toHaveLength(2)
    expect(errorEvents()).toEqual([
      {
        event: 'slack_shared_workspace_startup_auth_test_failed',
        channel: 'channels/broken',
        providerError: 'invalid_auth',
      },
    ])
    expect(infoEvents()).toEqual([
      {
        event: 'slack_shared_workspace_startup_check',
        slackChannels: 2,
        unreadableChannels: 1,
        sharedAppPairs: 0,
        workspaceMismatches: 0,
      },
    ])
    expectNoToken(tokens)
  })

  it.each([
    ['an HTML page', 'text/html', '<html><body>Bad gateway</body></html>'],
    ['JSON null', 'application/json', 'null'],
  ])(
    'a non-JSON 2xx auth.test body (%s) is a failed auth.test with http_200',
    async (_label, contentType, body) => {
      const c = fakeSlackChannelCluster()
      const token = fixtureBotToken('a')
      c.addSlackSecret('a-credentials', token)
      c.addChannel('a', slackSpec({ flag: false, secret: 'a-credentials' }))

      await withRawSlackAnswer(contentType, body, async requestPaths => {
        await runSlackSharedWorkspaceStartupCheck(c.gateway as unknown as K8sGateway)

        // Witness: the channel's auth.test was called once.
        expect(requestPaths).toEqual(['/api/auth.test'])
      })

      expect(errorEvents()).toEqual([
        {
          event: 'slack_shared_workspace_startup_auth_test_failed',
          channel: 'channels/a',
          providerError: 'http_200',
        },
      ])
      expect(infoEvents()).toEqual([
        {
          event: 'slack_shared_workspace_startup_check',
          slackChannels: 1,
          unreadableChannels: 1,
          sharedAppPairs: 0,
          workspaceMismatches: 0,
        },
      ])
      expectNoToken([token])
    }
  )

  it('a network failure before Slack answers auth.test is an unreadable channel with errorName TypeError', async () => {
    const c = fakeSlackChannelCluster()
    const token = fixtureBotToken('a')
    c.addSlackSecret('a-credentials', token)
    c.addChannel('a', slackSpec({ flag: false, secret: 'a-credentials' }))
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    await withClosedSlackPort(async root => {
      await runSlackSharedWorkspaceStartupCheck(c.gateway as unknown as K8sGateway)

      // Witness: the one request went to auth.test on the closed port.
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(fetchSpy.mock.calls[0]![0]).toBe(`${root}/auth.test`)
    })

    // Witness: the exact line is present with the error class, not its message.
    expect(errorEvents()).toEqual([
      {
        event: 'slack_shared_workspace_startup_channel_unreadable',
        channel: 'channels/a',
        errorName: 'TypeError',
      },
    ])
    expect(JSON.stringify([...error.mock.calls, ...info.mock.calls])).not.toContain('fetch failed')
    expect(infoEvents()).toEqual([
      {
        event: 'slack_shared_workspace_startup_check',
        slackChannels: 1,
        unreadableChannels: 1,
        sharedAppPairs: 0,
        workspaceMismatches: 0,
      },
    ])
    expectNoToken([token])
  })

  it('a failed list request logs the error class only', async () => {
    const { gateway } = cluster([{ name: 'a', flag: false, workspace: T1 }])
    const err = apiException(500, 'InternalError')
    gateway.listResource.mockRejectedValueOnce(err)

    await expect(
      runSlackSharedWorkspaceStartupCheck(gateway as unknown as K8sGateway)
    ).resolves.toBeUndefined()

    // Witness: the list request was made, once.
    expect(gateway.listResource).toHaveBeenCalledTimes(1)
    expect(gateway.listResource).toHaveBeenCalledWith('communicationchannels', '*')
    expect(errorEvents()).toEqual([
      { event: 'slack_shared_workspace_startup_list_failed', errorName: 'Error' },
    ])
    expect(errorEvents()[0]).not.toHaveProperty('err')
    expectNoApiserverDetail(err, error.mock.calls)
    expect(info).not.toHaveBeenCalled()
    expect(fake.requests).toHaveLength(0)
  })

  it('an unreadable Secret: one error without apiserver detail, and the counts', async () => {
    const { gateway, tokens } = cluster([{ name: 'a', flag: false, workspace: T1 }])
    const err = apiException(403, 'Forbidden')
    gateway.getSecret.mockRejectedValueOnce(err)

    await runSlackSharedWorkspaceStartupCheck(gateway as unknown as K8sGateway)

    expect(gateway.getSecret).toHaveBeenCalledWith('a-credentials', 'channels')
    expect(errorEvents()).toEqual([
      {
        event: 'slack_shared_workspace_startup_channel_unreadable',
        channel: 'channels/a',
        errorName: 'Error',
      },
    ])
    expect(typeof errorEvents()[0]!.errorName).toBe('string')
    expectNoApiserverDetail(err, error.mock.calls)
    expect(infoEvents()).toEqual([
      {
        event: 'slack_shared_workspace_startup_check',
        slackChannels: 1,
        unreadableChannels: 1,
        sharedAppPairs: 0,
        workspaceMismatches: 0,
      },
    ])
    expect(fake.requests).toHaveLength(0)
    expectNoToken(tokens)
  })

  it('a missing Secret is reported as no token', async () => {
    // The fake's getSecret rejects with the real client's ApiException(404),
    // whose status is on `.code`.
    const c = fakeSlackChannelCluster()
    c.addChannel('no-secret', slackSpec({ flag: false, secret: 'no-secret-credentials' }))
    const gateway = c.gateway

    await runSlackSharedWorkspaceStartupCheck(gateway as unknown as K8sGateway)

    expect(gateway.getSecret).toHaveBeenCalledWith('no-secret-credentials', 'channels')
    await expect(gateway.getSecret.mock.results[0]!.value).rejects.toBeInstanceOf(ApiException)
    expect(errorEvents()).toEqual([
      {
        event: 'slack_shared_workspace_startup_auth_test_failed',
        channel: 'channels/no-secret',
        providerError: 'slack_bot_token_missing',
      },
    ])
    expect(errorEvents().map(event => event.event)).not.toContain(
      'slack_shared_workspace_startup_channel_unreadable'
    )
    expect(infoEvents()).toEqual([
      {
        event: 'slack_shared_workspace_startup_check',
        slackChannels: 1,
        unreadableChannels: 1,
        sharedAppPairs: 0,
        workspaceMismatches: 0,
      },
    ])
    expect(fake.requests).toHaveLength(0)
  })

  it('a channel with only the reply flags is a Slack channel of the check', async () => {
    const { gateway, tokens } = cluster([
      { name: 'flags-only', flag: true, workspace: T1, onlyReplyFlags: true, bot: 'a' },
      { name: 'b', flag: true, workspace: T1, bot: 'a' },
    ])

    await runSlackSharedWorkspaceStartupCheck(gateway as unknown as K8sGateway)

    // Witness: both channels' tokens were read (one token, two calls).
    expect(fake.requests.map(entry => entry.token)).toEqual([tokens[0], tokens[0]])
    expect(errorEvents()).toEqual([
      {
        event: 'slack_shared_app',
        channels: ['channels/flags-only', 'channels/b'],
        workspaces: [T1],
      },
    ])
    expect(infoEvents()).toEqual([expect.objectContaining({ slackChannels: 2, sharedAppPairs: 1 })])
    expectNoToken(tokens)
  })

  it('a stored workspace that differs from the token workspace is logged', async () => {
    const { gateway, tokens } = cluster([
      { name: 'a', flag: false, workspace: T1, storedWorkspace: T2 },
    ])

    await runSlackSharedWorkspaceStartupCheck(gateway as unknown as K8sGateway)

    expect(errorEvents()).toEqual([
      {
        event: 'slack_shared_workspace_startup_workspace_mismatch',
        channel: 'channels/a',
        storedWorkspaceId: T2,
        workspace: T1,
      },
    ])
    expect(infoEvents()).toEqual([expect.objectContaining({ workspaceMismatches: 1 })])
    expectNoToken(tokens)
  })

  it('a workspace that only an old Slack list holds is not compared', async () => {
    const { gateway, tokens } = cluster([
      { name: 'list-only', flag: false, workspace: T1, listWorkspace: T2 },
      { name: 'both', flag: false, workspace: T1, storedWorkspace: T1, listWorkspace: T2 },
    ])

    await runSlackSharedWorkspaceStartupCheck(gateway as unknown as K8sGateway)

    // Witness: Slack was asked for the workspace of both channels.
    expect(fake.requests.map(entry => entry.token)).toEqual(tokens)
    expect(errorEvents()).toEqual([])
    expect(infoEvents()).toEqual([
      expect.objectContaining({ slackChannels: 2, workspaceMismatches: 0 }),
    ])
    expectNoToken(tokens)
  })
})
