/**
 * pr01-jozer-r2-fix X2: `initializeAdapters()` reports a Slack or Teams channel on a pod
 * without the hand-off token, on every run (start and `restart`), with one
 * `handoff_token_missing` error line.
 *
 * The tests run the real `initializeAdapters()` with `config.channelReaderHandoffToken`
 * mutated and restored. Case (i) connects a Slack adapter whose `connect` is stubbed, so
 * no request leaves the process; the other cases resolve no credentials, so no adapter
 * connects.
 */
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SlackAdapter } from '../channels/slack'
import { config } from '../config'
import type { ResolvedCredentials } from '../credentials'
import { ChannelReader } from '../main'
import { RPCClient } from '../rpcClient'
import { initializeFromResolver } from '../testSupport/channelAdapterBinding'
import type { CommunicationChannelCRD } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const MCP_HOST_BASE_URL = `http://${['mcp-host', 'test'].join('.')}`
const SLACK_WORKSPACE_ID = 'T0TOKENMISSING'

function slackChannel(name: string): CommunicationChannelCRD {
  return {
    name,
    namespace: 'channels',
    spec: {
      hostRef: 'test-host',
      credentialsSecretRef: { name: `cc-${name}-credentials` },
      slackSettings: { workspaceId: SLACK_WORKSPACE_ID },
    },
  }
}

function teamsChannel(name: string): CommunicationChannelCRD {
  return {
    name,
    namespace: 'channels',
    spec: {
      hostRef: 'test-host',
      credentialsSecretRef: { name: `cc-${name}-credentials` },
      teams: [],
      teamsSettings: {
        appId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82',
        tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
        appName: 'evenfire',
        replyOnlyWhenMentioned: false,
      },
    },
  }
}

function telegramChannel(name: string): CommunicationChannelCRD {
  return {
    name,
    namespace: 'channels',
    spec: {
      hostRef: 'test-host',
      credentialsSecretRef: { name: `cc-${name}-credentials` },
      telegramSettings: { replyOnlyWhenMentioned: true },
    },
  }
}

function reader(
  channels: CommunicationChannelCRD[],
  credentials: ResolvedCredentials = {}
): ChannelReader {
  return new ChannelReader({
    rpcClient: new RPCClient(MCP_HOST_BASE_URL),
    notificationDeliveryClient: null,
    channels,
    credentialsResolver: { resolve: vi.fn(async () => credentials) },
  })
}

describe('X2 · handoff_token_missing', () => {
  let savedToken: string
  let log: MockInstance<typeof console.log>
  let warn: MockInstance<typeof console.warn>
  let error: MockInstance<typeof console.error>

  /** The `handoff_token_missing` lines written so far. */
  function tokenMissingLines(): Record<string, unknown>[] {
    return error.mock.calls
      .map(call => String(call[0]))
      .filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(entry => entry.msg === 'handoff_token_missing')
  }

  function logged(line: string): number {
    return log.mock.calls.filter(call => call[0] === line).length
  }

  beforeEach(() => {
    savedToken = config.channelReaderHandoffToken
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    config.channelReaderHandoffToken = savedToken
    vi.restoreAllMocks()
  })

  it('(i) a Slack channel without the token logs one line', async () => {
    config.channelReaderHandoffToken = ''
    const connect = vi.spyOn(SlackAdapter.prototype, 'connect').mockResolvedValue(undefined)
    await initializeFromResolver(
      reader([slackChannel('slack-a')], { slackBotToken: 'xoxb-fixture-token-missing' })
    )
    expect(tokenMissingLines()).toEqual([
      { level: 'error', msg: 'handoff_token_missing', slackChannels: 1, teamsChannels: 0 },
    ])
    // Liveness witnesses: the same call read the Slack channel and connected its adapter.
    expect(logged('[Main] needsSlack: true')).toBe(1)
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('(ii) a Teams channel without the token logs one line', async () => {
    config.channelReaderHandoffToken = ''
    await initializeFromResolver(reader([teamsChannel('teams-a')]))
    expect(tokenMissingLines()).toEqual([
      { level: 'error', msg: 'handoff_token_missing', slackChannels: 0, teamsChannels: 1 },
    ])
    expect(logged('[Main] needsTeams: true')).toBe(1)
  })

  it('(iii) a Telegram-only pod without the token logs nothing', async () => {
    config.channelReaderHandoffToken = ''
    await initializeFromResolver(reader([telegramChannel('telegram-a')]))
    expect(tokenMissingLines()).toEqual([])
    // Liveness witness: the same call read the Telegram channel.
    expect(logged('[Main] needsTelegram: true')).toBe(1)
    expect(logged('[Main] needsSlack: false')).toBe(1)
  })

  it('(iv) a Slack channel with the token logs nothing', async () => {
    config.channelReaderHandoffToken = 'handoff-fixture-token'
    await initializeFromResolver(reader([slackChannel('slack-b')]))
    expect(tokenMissingLines()).toEqual([])
    expect(logged('[Main] needsSlack: true')).toBe(1)
  })

  it('(v) a Slack channel added to a Telegram-only pod is reported on the next run', async () => {
    config.channelReaderHandoffToken = ''
    const channelReader = reader([telegramChannel('telegram-b')])
    await initializeFromResolver(channelReader)
    expect(tokenMissingLines()).toEqual([])
    expect(logged('[Main] needsTelegram: true')).toBe(1)
    // A restart replaces the reader's channel set before it initializes the adapters.
    const internals = channelReader as unknown as { channels: CommunicationChannelCRD[] }
    internals.channels = [...internals.channels, slackChannel('slack-c')]
    await initializeFromResolver(channelReader)
    expect(tokenMissingLines()).toEqual([
      { level: 'error', msg: 'handoff_token_missing', slackChannels: 1, teamsChannels: 0 },
    ])
    expect(logged('[Main] needsSlack: true')).toBe(1)
  })

  it('(vi) the line comes before the early return when no adapter connects', async () => {
    config.channelReaderHandoffToken = ''
    await initializeFromResolver(reader([slackChannel('slack-d')]))
    expect(tokenMissingLines()).toEqual([
      { level: 'error', msg: 'handoff_token_missing', slackChannels: 1, teamsChannels: 0 },
    ])
    // Liveness witness: the same call returned early because no adapter connected.
    expect(
      warn.mock.calls.filter(call =>
        String(call[0]).startsWith('[Main] No channel adapters connected')
      )
    ).toHaveLength(1)
  })
})
