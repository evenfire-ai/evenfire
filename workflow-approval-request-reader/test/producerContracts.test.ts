import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handoffSlackMessageToChannelReader } from '../src/channelReaderClient.js'
import type { ReaderConfig } from '../src/config.js'
import { verifySlackTargetSignature } from '../src/controlApiClient.js'
import { normalizeProviderMessage } from '../src/decisionHandler.js'

// The 200 body control-api's verify-signature route returns; its own route test
// asserts the route output equals this file.
const CONTROL_API_VERIFY_SIGNATURE_BODY = new URL(
  '../../control-api/test/fixtures/verify-signature-slack-success-body.json',
  import.meta.url
)
// The slack.message hand-off body this package posts; channel-reader's tests feed
// this file to its hand-off handler.
const SLACK_MESSAGE_HANDOFF_BODY = new URL(
  './fixtures/slack-message-handoff-body.json',
  import.meta.url
)

const cfg = (): ReaderConfig =>
  ({
    controlApiBaseUrl: 'http://control-api:8090',
    controlApiToken: 'test-token',
    controlApiTimeoutMs: 4000,
    channelReaderUrlTemplate: 'http://channel-reader-{host}:8099',
    channelReaderHandoffToken: 'test-token',
    channelReaderHandoffTimeoutMs: 4000,
  }) as ReaderConfig

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('bodies exchanged with the real producers and consumers', () => {
  it('accepts the verify-signature body control-api produces', async () => {
    const body = JSON.parse(readFileSync(CONTROL_API_VERIFY_SIGNATURE_BODY, 'utf8')) as Record<
      string,
      unknown
    >
    expect(typeof body.botUserId).toBe('string')
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      verifySlackTargetSignature(cfg(), {
        targetId: 'slack:target-a',
        timestamp: '1764500000',
        signature: 'v0=fake-signature',
        rawBody: Buffer.from('{"type":"event_callback"}'),
      })
    ).resolves.toEqual(body)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('posts the slack.message hand-off body channel-reader consumes', async () => {
    const payload = {
      type: 'event_callback',
      team_id: 'T0FIXTURE1',
      event_id: 'Ev0FIXTURE1',
      event: {
        type: 'app_mention',
        user: 'U0FIXTUREUSER',
        channel: 'C0FIXTURE1',
        text: '<@U0FIXTUREA> /approve',
        ts: '1764500000.000100',
      },
    }
    const command = normalizeProviderMessage('slack', payload, {
      botUserId: 'U0FIXTUREA',
      stripLeadingMention: true,
    })
    expect(command).not.toBeNull()
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) })
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      handoffSlackMessageToChannelReader(
        cfg(),
        {
          targetId: 'slack:target-a',
          hostRef: 'agent-a',
          communicationChannelRef: 'channels/slack-app',
          providerWorkspaceId: 'T0FIXTURE1',
          replyInThreads: true,
          replyOnlyWhenMentioned: true,
          botUserId: 'U0FIXTUREA',
        },
        command!,
        true
      )
    ).resolves.toEqual({ ok: true })

    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
    expect(url).toBe('http://channel-reader-agent-a:8099/internal/slack/handoff')
    expect(JSON.parse(String(init.body))).toEqual(
      JSON.parse(readFileSync(SLACK_MESSAGE_HANDOFF_BODY, 'utf8'))
    )
  })
})
