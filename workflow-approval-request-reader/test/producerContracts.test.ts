import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handoffSlackMessageToChannelReader } from '../src/channelReaderClient.js'
import type { ReaderConfig } from '../src/config.js'
import { verifySlackTargetSignature } from '../src/controlApiClient.js'
import { normalizeProviderMessage } from '../src/decisionHandler.js'

// The 200 bodies control-api's verify-signature route returns, for a request with
// `botIdentity: 'required'` and for one with `not_required`; its own route tests
// assert the route output equals these files.
const CONTROL_API_VERIFY_SIGNATURE_BODY = new URL(
  '../../control-api/test/fixtures/verify-signature-slack-success-body.json',
  import.meta.url
)
const CONTROL_API_VERIFY_SIGNATURE_BODY_NO_IDENTITY = new URL(
  '../../control-api/test/fixtures/verify-signature-slack-success-body-no-identity.json',
  import.meta.url
)

function readBody(file: URL): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
}

const verifyRequest = {
  targetId: 'slack:target-a',
  timestamp: '1764500000',
  signature: 'v0=fake-signature',
  rawBody: Buffer.from('{"type":"event_callback"}'),
}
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
  it('the result follows the identity request: required reads the id control-api produces', async () => {
    const body = readBody(CONTROL_API_VERIFY_SIGNATURE_BODY)
    expect(body.botUserId).toBe('U0FIXTUREA')
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      verifySlackTargetSignature(cfg(), { ...verifyRequest, botIdentity: 'required' })
    ).resolves.toEqual(body)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toMatchObject({ botIdentity: 'required' })
  })

  it('the result follows the identity request: required refuses the body without an identity', async () => {
    const body = readBody(CONTROL_API_VERIFY_SIGNATURE_BODY_NO_IDENTITY)
    expect(body).not.toHaveProperty('botUserId')
    expect(body.ok).toBe(true)
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      verifySlackTargetSignature(cfg(), { ...verifyRequest, botIdentity: 'required' })
    ).resolves.toEqual({ ok: false, status: 502, error: 'slack_bot_user_id_missing' })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.each([
    ['without an identity', CONTROL_API_VERIFY_SIGNATURE_BODY_NO_IDENTITY],
    ['with an identity', CONTROL_API_VERIFY_SIGNATURE_BODY],
  ])(
    'the result follows the identity request: not_required gives no bot user id from the body %s',
    async (_name, file) => {
      const body = readBody(file)
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
      vi.stubGlobal('fetch', fetchMock)

      const { botUserId: _ignored, ...target } = body
      await expect(
        verifySlackTargetSignature(cfg(), { ...verifyRequest, botIdentity: 'not_required' })
      ).resolves.toEqual({ ...target, botUserId: null })
      expect(fetchMock).toHaveBeenCalledOnce()
      const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
      expect(JSON.parse(String(init.body))).toMatchObject({ botIdentity: 'not_required' })
    }
  )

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
