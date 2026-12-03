import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handoffSlackMessageToChannelReader } from '../src/channelReaderClient.js'
import type { ReaderConfig } from '../src/config.js'
import { resolveTeamsTarget, verifySlackTargetSignature } from '../src/controlApiClient.js'
import { normalizeSlackEventMessage } from '../src/decisionHandler.js'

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
// The verify-signature request bodies this package sends, one per identity request;
// control-api's route test re-signs each one and posts it to the real route.
const VERIFY_SIGNATURE_REQUEST_BODY_REQUIRED = new URL(
  '../../control-api/test/fixtures/verify-signature-slack-request-body-required.json',
  import.meta.url
)
const VERIFY_SIGNATURE_REQUEST_BODY_NOT_REQUIRED = new URL(
  '../../control-api/test/fixtures/verify-signature-slack-request-body-not-required.json',
  import.meta.url
)
// The 200 body control-api's Teams target resolve route returns; its own route test
// asserts the route output equals this file.
const CONTROL_API_TEAMS_RESOLVE_BODY = new URL(
  '../../control-api/test/fixtures/teams-resolve-success-body.json',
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

  it.each([
    ['required', VERIFY_SIGNATURE_REQUEST_BODY_REQUIRED, CONTROL_API_VERIFY_SIGNATURE_BODY],
    [
      'not_required',
      VERIFY_SIGNATURE_REQUEST_BODY_NOT_REQUIRED,
      CONTROL_API_VERIFY_SIGNATURE_BODY_NO_IDENTITY,
    ],
  ] as const)(
    'posts the %s verify-signature request body control-api consumes',
    async (botIdentity, requestFile, responseFile) => {
      const fixture = readBody(requestFile)
      expect(fixture.botIdentity).toBe(botIdentity)
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => readBody(responseFile),
      })
      vi.stubGlobal('fetch', fetchMock)
      const request = {
        targetId: 'slack:target-a',
        timestamp: String(fixture.timestamp),
        signature: String(fixture.signature),
        rawBody: Buffer.from(String(fixture.rawBodyBase64), 'base64'),
      }

      const result =
        botIdentity === 'required'
          ? await verifySlackTargetSignature(cfg(), { ...request, botIdentity: 'required' })
          : await verifySlackTargetSignature(cfg(), { ...request, botIdentity: 'not_required' })

      expect(result.ok).toBe(true)
      expect(fetchMock).toHaveBeenCalledOnce()
      const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
      expect(JSON.parse(String(init.body))).toEqual(fixture)
    }
  )

  it("resolveTeamsTarget accepts the 200 body control-api's resolve route produces", async () => {
    const body = readBody(CONTROL_API_TEAMS_RESOLVE_BODY)
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
    vi.stubGlobal('fetch', fetchMock)

    await expect(resolveTeamsTarget(cfg(), { targetId: 'teams:target-a' })).resolves.toEqual(body)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
    expect(String(url)).toBe(
      `http://control-api:8090/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(
        'teams:target-a'
      )}/resolve`
    )
    expect(init.method).toBe('GET')
  })

  it('posts the slack.message hand-off body channel-reader consumes', async () => {
    // The target and the bot user id come from control-api's verify-signature body,
    // read by the real client, and are composed the way server.ts builds its Slack target.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => readBody(CONTROL_API_VERIFY_SIGNATURE_BODY),
      })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) })
    vi.stubGlobal('fetch', fetchMock)
    const verified = await verifySlackTargetSignature(cfg(), {
      ...verifyRequest,
      botIdentity: 'required',
    })
    if (!verified.ok) throw new Error(`verify-signature fixture refused: ${verified.error}`)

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
    const command = normalizeSlackEventMessage(payload, {
      botUserId: verified.botUserId,
      stripLeadingMention: true,
    })
    expect(command).not.toBeNull()

    await expect(
      handoffSlackMessageToChannelReader(
        cfg(),
        {
          targetId: verifyRequest.targetId,
          hostRef: verified.hostRef,
          communicationChannelRef: verified.communicationChannelRef,
          providerWorkspaceId: verified.providerWorkspaceId,
          replyInThreads: verified.replyInThreads === true,
          replyOnlyWhenMentioned: verified.replyOnlyWhenMentioned === true,
        },
        command!,
        true
      )
    ).resolves.toEqual({ ok: true })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [url, init] = fetchMock.mock.calls[1]! as [string, RequestInit]
    expect(url).toBe('http://channel-reader-agent-a:8099/internal/slack/handoff')
    expect(JSON.parse(String(init.body))).toEqual(
      JSON.parse(readFileSync(SLACK_MESSAGE_HANDOFF_BODY, 'utf8'))
    )
  })
})
