import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer as createHttpServer } from 'node:http'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  type SlackTargetHandoffContext,
  type TeamsTargetHandoffContext,
  handoffSlackMessageToChannelReader,
  handoffTeamsMessageToChannelReader,
} from '../src/channelReaderClient.js'
import type { ReaderConfig } from '../src/config.js'
import {
  normalizeSlackActionMessage,
  normalizeSlackEventMessage,
  normalizeTeamsMessage,
} from '../src/decisionHandler.js'

import { TEAMS_ACTIVITY, teamsMention } from './fixtures/teamsActivities.js'

vi.mock('../src/controlApiClient.js', () => ({
  recordTeamsThreadParticipation: vi.fn(),
  resolveTeamsTarget: vi.fn(),
  resolveCommunicationChannelRef: vi.fn(),
  sendSlackTargetMessage: vi.fn().mockResolvedValue({ ok: true }),
  sendTeamsTargetMessage: vi.fn().mockResolvedValue({ ok: true }),
  updateSlackTargetMessage: vi.fn().mockResolvedValue({ ok: true }),
  updateTeamsTargetMessage: vi.fn().mockResolvedValue({ ok: true }),
  verifySlackTargetSignature: vi.fn(),
}))

vi.mock('../src/teamsAuth.js', () => ({
  verifyTeamsAuthorization: vi.fn().mockResolvedValue({ ok: true }),
}))

const SLACK_TARGET_ID = 'slack:inbound-target'
const TEAMS_TARGET_ID = 'teams:inbound-target'
const HANDOFF_TOKEN = 'test-handoff-token'

type CapturedHandoff = {
  path: string
  authorization: string | undefined
  body: Record<string, unknown>
}

async function startHandoffReceiver(
  handler?: (path: string, body: Record<string, unknown>) => { status: number; body: unknown }
): Promise<{
  urlTemplate: string
  received: CapturedHandoff[]
  close: () => Promise<void>
}> {
  const received: CapturedHandoff[] = []
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      received.push({
        path: req.url || '/',
        authorization: req.headers.authorization,
        body: parsed,
      })
      const reply = handler ? handler(req.url || '/', parsed) : { status: 200, body: { ok: true } }
      res.writeHead(reply.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply.body))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    urlTemplate: `http://127.0.0.1:${port}`,
    received,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

function makeConfig(
  channelReaderUrlTemplate: string,
  mcpHostBaseUrl = 'http://127.0.0.1:1'
): ReaderConfig {
  return {
    port: 0,
    mcpHostBaseUrl,
    mcpHostRef: 'host-1',
    mcpHostTargets: [{ hostRef: 'host-1', baseUrl: mcpHostBaseUrl }],
    enabledMedia: new Set(['slack', 'teams']),
    mcpHostTimeoutMs: 5000,
    mcpHostMessageTimeoutMs: 120_000,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 1000,
    controlApiBaseUrl: '',
    controlApiToken: '',
    controlApiTimeoutMs: 4000,
    channelReaderUrlTemplate,
    channelReaderHandoffToken: HANDOFF_TOKEN,
    channelReaderHandoffTimeoutMs: 5000,
  }
}

async function postWebhook(
  server: http.Server,
  medium: 'slack' | 'teams',
  targetId: string,
  body: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: unknown }> {
  const { port } = server.address() as AddressInfo
  const response = await fetch(
    `http://127.0.0.1:${port}/webhooks/${medium}/${encodeURIComponent(targetId)}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...headers,
      },
      body,
    }
  )
  return { status: response.status, body: await response.json() }
}

async function waitForCount(items: unknown[], expected: number): Promise<void> {
  await vi.waitFor(() => {
    expect(items.length).toBeGreaterThanOrEqual(expected)
  })
}

const BOT_USER_ID = 'UBOTID'
/**
 * The mocked verify-signature answer for a target. Like control-api, it carries the bot
 * user id only when the reader asks for it with `botIdentity: 'required'`.
 */
/**
 * The verify answer, as the real client returns it: the bot user id for a `required`
 * request, and the thread state (`target.threadState`, `none` by default) for a request
 * that sent `opensThread`.
 */
function slackTargetAnswer(target: Record<string, unknown>) {
  const { threadState = 'none', ...rest } = target
  return async (_cfg: unknown, params: { botIdentity: string; opensThread?: boolean }) => ({
    ...rest,
    botUserId: params.botIdentity === 'required' ? BOT_USER_ID : null,
    threadState: params.opensThread === undefined ? null : threadState,
  })
}

const SLACK_HEADERS = {
  'x-slack-request-timestamp': '1710000000',
  'x-slack-signature': 'v0=verified-by-mock',
}

const TEAMS_HEADERS = {
  authorization: 'Bearer teams-verified-jwt',
}

describe('inbound attachments webhook normalization & handoff (X7 / X8)', () => {
  let createServer: typeof import('../src/server.js').createServer
  let verifySlackTargetSignature: ReturnType<typeof vi.fn>
  let resolveTeamsTarget: ReturnType<typeof vi.fn>
  let sendSlackTargetMessage: ReturnType<typeof vi.fn>
  let sendTeamsTargetMessage: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    vi.clearAllMocks()
    ;({ createServer } = await import('../src/server.js'))
    const controlApi = await import('../src/controlApiClient.js')
    verifySlackTargetSignature = vi.mocked(controlApi.verifySlackTargetSignature)
    resolveTeamsTarget = vi.mocked(controlApi.resolveTeamsTarget)
    vi.mocked(controlApi.recordTeamsThreadParticipation).mockResolvedValue({
      ok: true,
      threadState: 'none',
    })
    sendSlackTargetMessage = vi.mocked(controlApi.sendSlackTargetMessage)
    sendTeamsTargetMessage = vi.mocked(controlApi.sendTeamsTargetMessage)
    sendSlackTargetMessage.mockResolvedValue({ ok: true })
    sendTeamsTargetMessage.mockResolvedValue({ ok: true })

    verifySlackTargetSignature.mockImplementation(
      slackTargetAnswer({
        ok: true,
        hostRef: 'host-1',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: false,
        replyOnlyWhenMentioned: false,
        // The thread replies below are in a thread bot A follows alone.
        threadState: 'sole',
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )
    resolveTeamsTarget.mockResolvedValue({
      ok: true,
      hostRef: 'host-1',
      communicationChannelRef: 'channels/teams-bot',
      providerWorkspaceId: 'tenant-1',
      replyOnlyWhenMentioned: false,
      appId: 'teams-app-1',
      appName: 'evenfire',
      tenantId: 'tenant-1',
      channelName: 'teams-bot',
      channelNamespace: 'channels',
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('normalizes_slack_file_share_with_text', async () => {
    const handoff = await startHandoffReceiver()
    const server = createServer(makeConfig(handoff.urlTemplate))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    try {
      const payload = {
        type: 'event_callback',
        team_id: 'T123',
        event_id: 'Ev-s7-file-share-1',
        authorizations: [{ team_id: 'T123', user_id: 'UBOTID', is_bot: true }],
        event: {
          type: 'message',
          subtype: 'file_share',
          user: 'U123',
          channel: 'C123',
          text: 'Please review these files',
          ts: '1710000100.000001',
          thread_ts: '1710000099.000001',
          files: [
            {
              id: 'F_PDF_1',
              name: 'contract.pdf',
              mimetype: 'application/pdf',
              size: 4096,
              url_private_download:
                'https://files.slack.com/files-pri/T123-F_PDF_1/download/contract.pdf',
              url_private: 'https://files.slack.com/files-pri/T123-F_PDF_1/contract.pdf',
              file_access: 'visible',
              is_external: false,
            },
            {
              id: 'F_BIN_2',
              name: 'NOTES',
              mimetype: 'application/octet-stream',
              size: 128,
              url_private_download: 'https://files.slack.com/files-pri/T123-F_BIN_2/download/notes',
              url_private: 'https://files.slack.com/files-pri/T123-F_BIN_2/notes',
            },
            {
              id: 'F_CONNECT_3',
              name: 'shared.xlsx',
              file_access: 'check_file_info',
              is_external: false,
            },
            {
              id: 'F_EXT_4',
              name: 'drive-doc',
              mimetype: 'application/vnd.google-apps.document',
              is_external: true,
              url_private: 'https://docs.google.com/document/d/abc',
            },
          ],
        },
      }

      const response = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify(payload),
        SLACK_HEADERS
      )

      expect(response).toEqual({ status: 200, body: { ok: true } })
      await waitForCount(handoff.received, 1)

      expect(handoff.received).toHaveLength(1)
      expect(handoff.received[0]!.path).toBe('/internal/slack/handoff')
      expect(handoff.received[0]!.authorization).toBe(`Bearer ${HANDOFF_TOKEN}`)
      expect(handoff.received[0]!.body).toEqual({
        kind: 'slack.attachment-message.v1',
        content: 'Please review these files',
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C123',
        providerEventId: 'slack:T123:C123:1710000100.000001',
        providerMessageTs: '1710000100.000001',
        threadTs: '1710000099.000001',
        responseThreadTs: null,
        slackEventKind: 'event_callback',
        mentionedTargetBot: false,
        attachments: [
          {
            providerAttachmentId: 'F_PDF_1',
            filename: 'contract.pdf',
            declaredMediaType: 'application/pdf',
            reportedSizeBytes: 4096,
            downloadRef: {
              provider: 'slack',
              fileId: 'F_PDF_1',
              urlPrivateDownload:
                'https://files.slack.com/files-pri/T123-F_PDF_1/download/contract.pdf',
              urlPrivate: 'https://files.slack.com/files-pri/T123-F_PDF_1/contract.pdf',
              fileAccess: 'visible',
              isExternal: false,
            },
          },
          {
            providerAttachmentId: 'F_BIN_2',
            filename: 'NOTES',
            declaredMediaType: 'application/octet-stream',
            reportedSizeBytes: 128,
            downloadRef: {
              provider: 'slack',
              fileId: 'F_BIN_2',
              urlPrivateDownload: 'https://files.slack.com/files-pri/T123-F_BIN_2/download/notes',
              urlPrivate: 'https://files.slack.com/files-pri/T123-F_BIN_2/notes',
              fileAccess: null,
              isExternal: false,
            },
          },
          {
            providerAttachmentId: 'F_CONNECT_3',
            filename: 'shared.xlsx',
            declaredMediaType: null,
            reportedSizeBytes: null,
            downloadRef: {
              provider: 'slack',
              fileId: 'F_CONNECT_3',
              urlPrivateDownload: null,
              urlPrivate: null,
              fileAccess: 'check_file_info',
              isExternal: false,
            },
          },
          {
            providerAttachmentId: 'F_EXT_4',
            filename: 'drive-doc',
            declaredMediaType: 'application/vnd.google-apps.document',
            reportedSizeBytes: null,
            downloadRef: {
              provider: 'slack',
              fileId: 'F_EXT_4',
              urlPrivateDownload: null,
              urlPrivate: 'https://docs.google.com/document/d/abc',
              fileAccess: null,
              isExternal: true,
            },
          },
        ],
        providerTarget: {
          hostRef: 'host-1',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'slack-app',
        },
      })

      // Negative assertion with liveness witness: webhook reader made 0 external
      // file download calls (the only outbound fetch calls are the test POST
      // and the internal channel-reader handoff).
      const fetchedUrls = fetchSpy.mock.calls.map(call => String(call[0]))
      expect(fetchedUrls.some(url => url.includes('/internal/slack/handoff'))).toBe(true)
      expect(fetchedUrls.filter(url => url.includes('files.slack.com'))).toHaveLength(0)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await handoff.close()
    }
  })

  it('preserves_slack_empty_text_and_mention_only_file_share', async () => {
    verifySlackTargetSignature.mockImplementation(
      slackTargetAnswer({
        ok: true,
        hostRef: 'host-1',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: false,
        replyOnlyWhenMentioned: true,
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )

    const handoff = await startHandoffReceiver()
    const server = createServer(makeConfig(handoff.urlTemplate))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    try {
      // 1) DM file_share with empty text
      const dmRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-s8-dm-empty',
          authorizations: [{ team_id: 'T123', user_id: 'UBOTID' }],
          event: {
            type: 'message',
            subtype: 'file_share',
            user: 'U123',
            channel: 'D123',
            text: '',
            ts: '1710000200.000001',
            files: [
              {
                id: 'F_DM_1',
                name: 'receipt.pdf',
                mimetype: 'application/pdf',
                size: 1024,
                url_private_download:
                  'https://files.slack.com/files-pri/T123-F_DM_1/download/receipt.pdf',
              },
            ],
          },
        }),
        SLACK_HEADERS
      )
      expect(dmRes).toEqual({ status: 200, body: { ok: true } })

      // 2) Channel file_share whose text is only the bot's mention
      const mentionOnlyFileRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-s8-channel-mention-only-file',
          authorizations: [{ team_id: 'T123', user_id: 'UBOTID' }],
          event: {
            type: 'message',
            subtype: 'file_share',
            user: 'U123',
            channel: 'C123',
            text: '<@UBOTID>',
            ts: '1710000200.000002',
            files: [
              {
                id: 'F_CH_1',
                name: 'invoice.pdf',
                mimetype: 'application/pdf',
                size: 2048,
                url_private_download:
                  'https://files.slack.com/files-pri/T123-F_CH_1/download/invoice.pdf',
              },
            ],
          },
        }),
        SLACK_HEADERS
      )
      expect(mentionOnlyFileRes).toEqual({ status: 200, body: { ok: true } })

      // 3) Negative control: mention-only message WITHOUT files must still be ignored
      const mentionOnlyNoFileRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-s8-channel-mention-only-no-file',
          authorizations: [{ team_id: 'T123', user_id: 'UBOTID' }],
          event: {
            type: 'message',
            user: 'U123',
            channel: 'C123',
            text: '<@UBOTID>',
            ts: '1710000200.000003',
          },
        }),
        SLACK_HEADERS
      )
      expect(mentionOnlyNoFileRes).toEqual({ status: 200, body: { ok: true, ignored: true } })

      await waitForCount(handoff.received, 2)
      expect(handoff.received).toHaveLength(2)
      expect(handoff.received[0]!.body).toMatchObject({
        kind: 'slack.attachment-message.v1',
        content: '',
        providerChannelId: 'D123',
        slackEventKind: 'event_callback',
        attachments: [expect.objectContaining({ providerAttachmentId: 'F_DM_1' })],
      })
      expect(handoff.received[1]!.body).toMatchObject({
        kind: 'slack.attachment-message.v1',
        content: '',
        providerChannelId: 'C123',
        slackEventKind: 'event_callback',
        attachments: [expect.objectContaining({ providerAttachmentId: 'F_CH_1' })],
      })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await handoff.close()
    }
  })

  it('accepts_slack_non_leading_mention_on_file_share_through_the_app_mention_copy', async () => {
    const handoff = await startHandoffReceiver()
    const server = createServer(makeConfig(handoff.urlTemplate))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    try {
      // Case A: under #1699 a message is admitted only when it starts with the bot
      // mention; the app_mention copy of the post carries a later mention and its files.
      // `files` on app_mention is declared by @slack/types (AppMentionEvent.files); no
      // captured delivery of one was available.
      verifySlackTargetSignature.mockImplementationOnce(
        slackTargetAnswer({
          ok: true,
          hostRef: 'host-1',
          communicationChannelRef: 'channels/slack-app',
          providerWorkspaceId: 'T123',
          replyInThreads: false,
          replyOnlyWhenMentioned: true,
          channelName: 'slack-app',
          channelNamespace: 'channels',
        })
      )
      const authPayloadRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-s50-auth-1',
          authorizations: [{ team_id: 'T123', user_id: 'UBOTID', is_bot: true }],
          event: {
            type: 'app_mention',
            user: 'U123',
            channel: 'C123',
            text: 'please analyze <@UBOTID>',
            ts: '1710000300.000001',
            files: [
              {
                id: 'F_S50_1',
                name: 'report.pdf',
                mimetype: 'application/pdf',
                size: 512,
                url_private_download:
                  'https://files.slack.com/files-pri/T123-F_S50_1/download/report.pdf',
              },
            ],
          },
        }),
        SLACK_HEADERS
      )
      expect(authPayloadRes).toEqual({ status: 200, body: { ok: true } })

      // Case C (negative with liveness witness): message mentioning <@UOTHER> is ignored
      verifySlackTargetSignature.mockImplementationOnce(
        slackTargetAnswer({
          ok: true,
          hostRef: 'host-1',
          communicationChannelRef: 'channels/slack-app',
          providerWorkspaceId: 'T123',
          replyInThreads: false,
          replyOnlyWhenMentioned: true,
          channelName: 'slack-app',
          channelNamespace: 'channels',
        })
      )
      const otherMentionRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-s50-other-3',
          authorizations: [{ team_id: 'T123', user_id: 'UBOTID', is_bot: true }],
          event: {
            type: 'message',
            subtype: 'file_share',
            user: 'U123',
            channel: 'C123',
            text: '<@UOTHER> please analyze',
            ts: '1710000300.000003',
            files: [
              {
                id: 'F_S50_3',
                name: 'other.pdf',
                mimetype: 'application/pdf',
                size: 100,
              },
            ],
          },
        }),
        SLACK_HEADERS
      )
      expect(otherMentionRes).toEqual({ status: 200, body: { ok: true, ignored: true } })

      await waitForCount(handoff.received, 1)
      expect(handoff.received).toHaveLength(1)
      expect(handoff.received[0]!.body).toMatchObject({
        kind: 'slack.attachment-message.v1',
        content: 'please analyze <@UBOTID>',
        attachments: [
          expect.objectContaining({ providerAttachmentId: 'F_S50_1', filename: 'report.pdf' }),
        ],
      })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await handoff.close()
    }
  })

  it('gates_and_strips_with_the_same_bot_mention_pattern_R1_L5', async () => {
    verifySlackTargetSignature.mockImplementation(
      slackTargetAnswer({
        ok: true,
        hostRef: 'host-1',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: false,
        replyOnlyWhenMentioned: true,
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )
    const handoff = await startHandoffReceiver()
    const server = createServer(makeConfig(handoff.urlTemplate))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    try {
      // Label form of the leading bot mention: the gate accepts it and the strip removes it.
      const labelRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-r1l5-label-1',
          authorizations: [{ team_id: 'T123', user_id: 'UBOTID', is_bot: true }],
          event: {
            type: 'message',
            user: 'U123',
            channel: 'C123',
            text: '<@UBOTID|evenfire> ask now',
            ts: '1710000950.000001',
          },
        }),
        SLACK_HEADERS
      )
      // Another user id that has the bot id as a prefix is not a bot mention.
      const prefixRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-r1l5-prefix-2',
          authorizations: [{ team_id: 'T123', user_id: 'UBOTID', is_bot: true }],
          event: {
            type: 'message',
            user: 'U123',
            channel: 'C123',
            text: '<@UBOTIDX> ask now',
            ts: '1710000950.000002',
          },
        }),
        SLACK_HEADERS
      )

      expect(labelRes).toEqual({ status: 200, body: { ok: true } })
      expect(prefixRes).toEqual({ status: 200, body: { ok: true, ignored: true } })
      // Liveness witness for the ignored request: the label-form request in this test reached
      // the handoff receiver, and only that one did.
      await waitForCount(handoff.received, 1)
      expect(handoff.received).toHaveLength(1)
      expect(handoff.received[0]!.body).toMatchObject({
        kind: 'slack.message',
        providerMessageTs: '1710000950.000001',
        content: 'ask now',
      })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await handoff.close()
    }
  })

  it('preserves_indentation_and_inner_whitespace_when_stripping_slack_bot_mention_R1_H1', async () => {
    verifySlackTargetSignature.mockImplementation(
      slackTargetAnswer({
        ok: true,
        hostRef: 'host-1',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: false,
        replyOnlyWhenMentioned: true,
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )
    const handoff = await startHandoffReceiver()
    const server = createServer(makeConfig(handoff.urlTemplate))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    function slackEvent(eventId: string, type: string, text: string, ts: string): string {
      return JSON.stringify({
        type: 'event_callback',
        team_id: 'T123',
        event_id: eventId,
        authorizations: [{ team_id: 'T123', user_id: 'UBOTID', is_bot: true }],
        event: { type, user: 'U123', channel: 'C123', text, ts },
      })
    }

    try {
      // Case A: channel message with a code block (indentation and an inner double space).
      const caseA = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        slackEvent(
          'Ev-r1h1-a',
          'message',
          '<@UBOTID> fix this:\n```\ndef f(x):\n    if x:\n        return  1\n```',
          '1710000960.000001'
        ),
        SLACK_HEADERS
      )
      expect(caseA).toEqual({ status: 200, body: { ok: true } })
      await waitForCount(handoff.received, 1)

      // Case B: a mention later in the post arrives as the app_mention copy (#1699), which
      // keeps that mention; indentation and inner whitespace stay.
      const caseB = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        slackEvent(
          'Ev-r1h1-b',
          'app_mention',
          'build this <@UBOTID> please:\nall:\n\tgo build  ./...\n',
          '1710000960.000002'
        ),
        SLACK_HEADERS
      )
      expect(caseB).toEqual({ status: 200, body: { ok: true } })
      await waitForCount(handoff.received, 2)

      // Case C: a mention alone on a middle line stays, neighbours untouched.
      const caseC = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        slackEvent(
          'Ev-r1h1-c',
          'app_mention',
          'see table\n<@UBOTID>\n| a  | b |',
          '1710000960.000003'
        ),
        SLACK_HEADERS
      )
      expect(caseC).toEqual({ status: 200, body: { ok: true } })
      await waitForCount(handoff.received, 3)

      expect(handoff.received).toHaveLength(3)
      // One assertion over the three cases, so a regression reports every case it breaks.
      const contentByTs = Object.fromEntries(
        handoff.received.map(r => [String(r.body.providerMessageTs), r.body.content])
      )
      expect(contentByTs).toEqual({
        '1710000960.000001': 'fix this:\n```\ndef f(x):\n    if x:\n        return  1\n```',
        '1710000960.000002': 'build this <@UBOTID> please:\nall:\n\tgo build  ./...',
        '1710000960.000003': 'see table\n<@UBOTID>\n| a  | b |',
      })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await handoff.close()
    }
  })

  // pr01-slack-accept-mark R6 (X5): the reader keeps no Slack dedupe state, so a repeated
  // delivery is handed off with the same provider event id; channel-reader's accept mark
  // decides it. A distinct event is handed off with its own id.
  it('hands_off_a_repeated_slack_delivery_with_its_provider_event_id_and_a_distinct_event_with_its_own', async () => {
    verifySlackTargetSignature.mockImplementation(
      slackTargetAnswer({
        ok: true,
        hostRef: 'host-1',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: false,
        replyOnlyWhenMentioned: true,
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )

    const handoff = await startHandoffReceiver()
    const server = createServer(makeConfig(handoff.urlTemplate))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    try {
      const plainMessagePayload = JSON.stringify({
        type: 'event_callback',
        team_id: 'T123',
        event_id: 'Ev-s9-message-1',
        authorizations: [{ team_id: 'T123', user_id: 'UBOTID' }],
        event: {
          type: 'message',
          user: 'U123',
          channel: 'C123',
          text: '<@UBOTID> summarize this',
          ts: '1710000400.000001',
        },
      })
      const fileSharePayload = JSON.stringify({
        type: 'event_callback',
        team_id: 'T123',
        event_id: 'Ev-s9-fileshare-2',
        authorizations: [{ team_id: 'T123', user_id: 'UBOTID' }],
        event: {
          type: 'message',
          subtype: 'file_share',
          user: 'U123',
          channel: 'C123',
          text: '<@UBOTID> summarize this',
          ts: '1710000400.000002',
          files: [
            {
              id: 'F_S9_1',
              name: 'summary.pdf',
              mimetype: 'application/pdf',
              size: 999,
            },
          ],
        },
      })

      const res1 = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        plainMessagePayload,
        SLACK_HEADERS
      )
      const retryRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        plainMessagePayload,
        SLACK_HEADERS
      )
      const res2 = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        fileSharePayload,
        SLACK_HEADERS
      )

      expect(res1).toEqual({ status: 200, body: { ok: true } })
      expect(res2).toEqual({ status: 200, body: { ok: true } })
      expect(retryRes).toEqual({ status: 200, body: { ok: true } })

      await waitForCount(handoff.received, 3)
      expect(handoff.received).toHaveLength(3)
      expect(handoff.received[0]!.body).toMatchObject({
        kind: 'slack.message',
        slackEventKind: 'event_callback',
        providerMessageTs: '1710000400.000001',
        content: 'summarize this',
      })
      expect(handoff.received[1]!.body).toMatchObject({
        kind: 'slack.message',
        providerEventId: handoff.received[0]!.body.providerEventId,
        providerMessageTs: '1710000400.000001',
      })
      expect(handoff.received[2]!.body.providerEventId).not.toBe(
        handoff.received[0]!.body.providerEventId
      )
      expect(handoff.received[2]!.body).toMatchObject({
        kind: 'slack.attachment-message.v1',
        slackEventKind: 'event_callback',
        providerMessageTs: '1710000400.000002',
        content: 'summarize this',
        attachments: [expect.objectContaining({ providerAttachmentId: 'F_S9_1' })],
      })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await handoff.close()
    }
  })

  it('populates_slack_thread_ts_even_when_reply_in_threads_is_false_and_tags_event_kind', async () => {
    verifySlackTargetSignature.mockImplementation(
      slackTargetAnswer({
        ok: true,
        hostRef: 'host-1',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: false,
        replyOnlyWhenMentioned: true,
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )

    const handoff = await startHandoffReceiver()
    const server = createServer(makeConfig(handoff.urlTemplate))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    try {
      // S56: replyInThreads=false still preserves inbound event.thread_ts while responseThreadTs is null
      await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-s56-thread-1',
          authorizations: [{ team_id: 'T123', user_id: 'UBOTID' }],
          event: {
            type: 'message',
            user: 'U123',
            channel: 'C123',
            text: '<@UBOTID> check thread file',
            ts: '1710000500.000002',
            thread_ts: '1710000500.000001',
          },
        }),
        SLACK_HEADERS
      )

      // S59: two consecutive block_actions on the same reused status bubble carry slackEventKind='block_actions'
      const makeBlockAction = (triggerId: string, actionValue: string) =>
        JSON.stringify({
          type: 'block_actions',
          trigger_id: triggerId,
          user: { id: 'U123' },
          team: { id: 'T123' },
          channel: { id: 'C123' },
          message: { ts: '1710000500.000010', thread_ts: '1710000500.000001' },
          actions: [{ value: actionValue }],
        })

      await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        makeBlockAction('trigger-s59-1', 'tool:a:aaaaaaaaaaaaaaaa'),
        SLACK_HEADERS
      )
      await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        makeBlockAction('trigger-s59-2', 'tool:a:bbbbbbbbbbbbbbbb'),
        SLACK_HEADERS
      )

      await waitForCount(handoff.received, 3)
      // The handoffs are fired without awaiting each other; compare them in a fixed order.
      const ordered = [...handoff.received].sort((a, b) => {
        const left = String((a.body as { providerEventId?: string }).providerEventId)
        const right = String((b.body as { providerEventId?: string }).providerEventId)
        return left < right ? -1 : left > right ? 1 : 0
      })
      expect(ordered.map(r => (r.body as { providerEventId?: string }).providerEventId)).toEqual([
        'slack:T123:C123:1710000500.000002',
        'slack:T123:C123:trigger-s59-1',
        'slack:T123:C123:trigger-s59-2',
      ])
      expect(ordered[0]!.body).toMatchObject({
        kind: 'slack.message',
        slackEventKind: 'event_callback',
        threadTs: '1710000500.000001',
        responseThreadTs: null,
        providerMessageTs: '1710000500.000002',
      })
      expect(ordered[1]!.body).toMatchObject({
        kind: 'slack.message',
        slackEventKind: 'block_actions',
        providerEventId: 'slack:T123:C123:trigger-s59-1',
        providerMessageTs: '1710000500.000010',
        threadTs: '1710000500.000001',
        responseThreadTs: null,
      })
      expect(ordered[2]!.body).toMatchObject({
        kind: 'slack.message',
        slackEventKind: 'block_actions',
        providerEventId: 'slack:T123:C123:trigger-s59-2',
        providerMessageTs: '1710000500.000010',
        threadTs: '1710000500.000001',
        responseThreadTs: null,
      })
      // D17-T3: the block_actions payload names the field slackEventKind and carries no other
      // key ending in "kind" (the pre-D17 name is gone from the wire).
      for (const received of ordered.slice(1)) {
        expect(
          Object.keys(received.body as Record<string, unknown>)
            .filter(key => /kind$/i.test(key))
            .sort()
        ).toEqual(['kind', 'slackEventKind'])
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await handoff.close()
    }
  })

  it('normalizes_teams_file_download_info_and_empty_text', async () => {
    const handoff = await startHandoffReceiver()
    const server = createServer(makeConfig(handoff.urlTemplate))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    try {
      const activityWithText = {
        type: 'message',
        id: 'teams-s13-act-1',
        text: 'Please summarize this report',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        from: { id: 'teams-user-1' },
        conversation: {
          id: 'a:personal-chat-1',
          conversationType: 'personal',
          tenantId: 'tenant-1',
        },
        channelData: { tenant: { id: 'tenant-1' } },
        attachments: [
          {
            contentType: 'application/vnd.microsoft.teams.file.download.info',
            contentUrl: 'https://tenant.sharepoint.com/personal/u/Documents/report.pdf',
            name: 'report.pdf',
            content: {
              downloadUrl: 'https://tenant.sharepoint.com/_layouts/15/download.aspx?UniqueId=u1',
              uniqueId: 'unique-file-1',
              fileType: 'pdf',
            },
          },
          {
            contentType: 'application/vnd.microsoft.teams.file.download.info',
            name: 'archive.custombin',
            content: {
              downloadUrl: 'https://tenant.sharepoint.com/_layouts/15/download.aspx?UniqueId=u2',
              fileType: 'custombin',
            },
          },
        ],
      }

      const emptyTextActivity = {
        ...activityWithText,
        id: 'teams-s13-act-2',
        text: '',
        attachments: [activityWithText.attachments[0]],
      }

      const res1 = await postWebhook(
        server,
        'teams',
        TEAMS_TARGET_ID,
        JSON.stringify(activityWithText),
        TEAMS_HEADERS
      )
      const res2 = await postWebhook(
        server,
        'teams',
        TEAMS_TARGET_ID,
        JSON.stringify(emptyTextActivity),
        TEAMS_HEADERS
      )

      expect(res1).toEqual({ status: 200, body: { ok: true } })
      expect(res2).toEqual({ status: 200, body: { ok: true } })
      await waitForCount(handoff.received, 2)

      expect(handoff.received[0]!.path).toBe('/internal/teams/handoff')
      expect(handoff.received[0]!.body).toEqual({
        kind: 'teams.attachment-message.v1',
        content: 'Please summarize this report',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: 'a:personal-chat-1',
        providerConversationId: 'a:personal-chat-1',
        providerThreadRootId: 'teams-s13-act-1',
        providerReplyToMessageId: 'teams-s13-act-1',
        providerSourceMessageId: 'teams-s13-act-1',
        providerChannelType: 'personal',
        providerEventId: 'teams:tenant-1:a:personal-chat-1:teams-s13-act-1',
        providerMessageId: 'teams-s13-act-1',
        mentionedTargetBot: false,
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        attachments: [
          {
            providerAttachmentId: 'unique-file-1',
            filename: 'report.pdf',
            declaredMediaType: 'application/pdf',
            reportedSizeBytes: null,
            downloadRef: {
              provider: 'teams',
              mode: 'file_download_info',
              downloadUrl: 'https://tenant.sharepoint.com/_layouts/15/download.aspx?UniqueId=u1',
              uniqueId: 'unique-file-1',
            },
          },
          {
            providerAttachmentId: 'teams:teams-s13-act-1:1',
            filename: 'archive.custombin',
            declaredMediaType: null,
            reportedSizeBytes: null,
            downloadRef: {
              provider: 'teams',
              mode: 'file_download_info',
              downloadUrl: 'https://tenant.sharepoint.com/_layouts/15/download.aspx?UniqueId=u2',
              uniqueId: null,
            },
          },
        ],
        providerTarget: {
          hostRef: 'host-1',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'teams-bot',
        },
      })

      expect(handoff.received[1]!.body).toMatchObject({
        kind: 'teams.attachment-message.v1',
        content: '',
        providerMessageId: 'teams-s13-act-2',
        providerThreadRootId: 'teams-s13-act-2',
        attachments: [expect.objectContaining({ providerAttachmentId: 'unique-file-1' })],
      })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await handoff.close()
    }
  })

  it('extracts_teams_inline_image_and_ignores_text_html', () => {
    const command = normalizeTeamsMessage({
      type: 'message',
      id: 'teams-s14-act-1',
      text: '',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: 'a:personal-chat-1',
        conversationType: 'personal',
        tenantId: 'tenant-1',
      },
      channelData: { tenant: { id: 'tenant-1' } },
      attachments: [
        {
          contentType: 'text/html',
          content:
            '<p><img src="https://smba.trafficmanager.net/amer/v3/attachments/1/views/original"></p>',
        },
        {
          contentType: 'image/png',
          contentUrl: 'https://smba.trafficmanager.net/amer/v3/attachments/1/views/original',
        },
        {
          contentType: 'application/octet-stream',
          name: 'dump.bin',
          contentUrl: 'https://smba.trafficmanager.net/amer/v3/attachments/2/views/original',
        },
      ],
    })

    expect(command).not.toBeNull()
    expect(command?.content).toBe('')
    expect(command?.attachmentErrors).toBeUndefined()
    expect(command?.attachments).toEqual([
      {
        providerAttachmentId: 'teams:teams-s14-act-1:1',
        filename: null,
        declaredMediaType: 'image/png',
        reportedSizeBytes: null,
        downloadRef: {
          provider: 'teams',
          mode: 'inline_content',
          contentUrl: 'https://smba.trafficmanager.net/amer/v3/attachments/1/views/original',
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
        },
      },
      {
        providerAttachmentId: 'teams:teams-s14-act-1:2',
        filename: 'dump.bin',
        declaredMediaType: 'application/octet-stream',
        reportedSizeBytes: null,
        downloadRef: {
          provider: 'teams',
          mode: 'inline_content',
          contentUrl: 'https://smba.trafficmanager.net/amer/v3/attachments/2/views/original',
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
        },
      },
    ])

    // Text-only message with ONLY a text/html body clone produces no attachments and no errors.
    const htmlOnly = normalizeTeamsMessage({
      type: 'message',
      id: 'teams-s14-act-2',
      text: 'plain hello',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: 'a:personal-chat-1',
        conversationType: 'personal',
        tenantId: 'tenant-1',
      },
      channelData: { tenant: { id: 'tenant-1' } },
      attachments: [{ contentType: 'text/html', content: '<p>plain hello</p>' }],
    })
    expect(htmlOnly?.content).toBe('plain hello')
    expect(htmlOnly?.attachments).toBeUndefined()
    expect(htmlOnly?.attachmentErrors).toBeUndefined()
  })

  it('reports_unsupported_teams_attachment_scope', async () => {
    resolveTeamsTarget.mockResolvedValue({
      ok: true,
      hostRef: 'host-1',
      communicationChannelRef: 'channels/teams-bot',
      providerWorkspaceId: 'tenant-1',
      replyOnlyWhenMentioned: true,
      appId: 'teams-app-1',
      appName: 'evenfire',
      tenantId: 'tenant-1',
      channelName: 'teams-bot',
      channelNamespace: 'channels',
    })

    const handoff = await startHandoffReceiver()
    const server = createServer(makeConfig(handoff.urlTemplate))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    try {
      const response = await postWebhook(
        server,
        'teams',
        TEAMS_TARGET_ID,
        JSON.stringify({
          type: 'message',
          id: 'teams-s16-act-1',
          text: '<at>evenfire</at> please review this channel file',
          recipient: { id: TEAMS_ACTIVITY.botId },
          entities: [teamsMention(TEAMS_ACTIVITY.botId, 'evenfire')],
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
          from: { id: 'teams-user-1' },
          conversation: {
            id: '19:abc@thread.tacv2;messageid=1001',
            conversationType: 'channel',
            tenantId: 'tenant-1',
          },
          channelData: {
            tenant: { id: 'tenant-1' },
            channel: { id: '19:abc@thread.tacv2' },
          },
          attachments: [
            {
              contentType: 'text/html',
              content: '<p><at>evenfire</at> please review this channel file</p>',
            },
            {
              contentType: 'application/vnd.microsoft.teams.file.download.info',
              name: 'channel-doc.pdf',
              content: { uniqueId: 'no-url-1' },
            },
            {
              contentType: 'application/vnd.microsoft.teams.card.file.info',
              name: 'channel-sheet.xlsx',
              content: {},
            },
          ],
        }),
        TEAMS_HEADERS
      )

      expect(response).toEqual({ status: 200, body: { ok: true } })
      await waitForCount(handoff.received, 1)
      expect(handoff.received[0]!.body).toMatchObject({
        kind: 'teams.attachment-message.v1',
        content: 'please review this channel file',
        providerThreadRootId: '1001',
        attachmentIngestErrors: [
          expect.objectContaining({
            filename: 'channel-doc.pdf',
            code: 'provider_scope_unsupported',
          }),
          expect.objectContaining({
            filename: 'channel-sheet.xlsx',
            code: 'provider_scope_unsupported',
          }),
        ],
      })
      expect(handoff.received[0]!.body.attachments).toBeUndefined()
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await handoff.close()
    }
  })

  it('carries_teams_provider_thread_root_id_separately_from_reply_to_message_id', async () => {
    const handoff = await startHandoffReceiver()
    const server = createServer(makeConfig(handoff.urlTemplate))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    try {
      // Root post with ;messageid=1001
      await postWebhook(
        server,
        'teams',
        TEAMS_TARGET_ID,
        JSON.stringify({
          type: 'message',
          id: '1001',
          // Outside a personal chat the reader acts only on a message that mentions the bot.
          text: '<at>evenfire</at> root post',
          recipient: { id: TEAMS_ACTIVITY.botId },
          entities: [teamsMention(TEAMS_ACTIVITY.botId, 'evenfire')],
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
          from: { id: 'teams-user-1' },
          conversation: {
            id: '19:abc@thread.tacv2;messageid=1001',
            conversationType: 'channel',
            tenantId: 'tenant-1',
          },
          channelData: {
            tenant: { id: 'tenant-1' },
            channel: { id: '19:abc@thread.tacv2' },
          },
        }),
        TEAMS_HEADERS
      )

      // Reply carrying body.replyToId='1002' and channelData.messageId='1003'
      await postWebhook(
        server,
        'teams',
        TEAMS_TARGET_ID,
        JSON.stringify({
          type: 'message',
          id: '1003',
          replyToId: '1002',
          text: '<at>evenfire</at> summarize it',
          recipient: { id: TEAMS_ACTIVITY.botId },
          entities: [teamsMention(TEAMS_ACTIVITY.botId, 'evenfire')],
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
          from: { id: 'teams-user-1' },
          conversation: {
            id: '19:abc@thread.tacv2;messageid=1001',
            conversationType: 'channel',
            tenantId: 'tenant-1',
          },
          channelData: {
            tenant: { id: 'tenant-1' },
            channel: { id: '19:abc@thread.tacv2' },
            messageId: '1003',
          },
        }),
        TEAMS_HEADERS
      )

      await waitForCount(handoff.received, 2)
      expect(handoff.received[0]!.body).toMatchObject({
        kind: 'teams.message',
        providerThreadRootId: '1001',
        providerReplyToMessageId: '1001',
        providerMessageId: '1001',
      })
      expect(handoff.received[1]!.body).toMatchObject({
        kind: 'teams.message',
        providerThreadRootId: '1001',
        providerReplyToMessageId: '1002',
        providerMessageId: '1003',
      })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await handoff.close()
    }
  })

  it('hands_off_a_teams_channel_root_post_and_its_replies_with_and_without_the_messageid_suffix', async () => {
    const handoff = await startHandoffReceiver()
    const server = createServer(makeConfig(handoff.urlTemplate))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const channelActivity = (
      conversationId: string,
      id: string,
      text: string,
      replyToId?: string
    ) => ({
      type: 'message',
      id,
      ...(replyToId ? { replyToId } : {}),
      // Outside a personal chat the reader acts only on a message that mentions the bot.
      text: `<at>evenfire</at> ${text}`,
      recipient: { id: TEAMS_ACTIVITY.botId },
      entities: [teamsMention(TEAMS_ACTIVITY.botId, 'evenfire')],
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: { id: conversationId, conversationType: 'channel', tenantId: 'tenant-1' },
      channelData: {
        tenant: { id: 'tenant-1' },
        channel: { id: '19:channel-1@thread.tacv2' },
      },
    })
    const bodyOf = (providerMessageId: string) => {
      const bodies = handoff.received
        .map(item => item.body)
        .filter(body => body.providerMessageId === providerMessageId)
      expect(bodies).toHaveLength(1)
      return bodies[0]
    }

    try {
      for (const activity of [
        channelActivity('19:channel-1@thread.tacv2', 'root-post-1', 'run tool 1'),
        channelActivity(
          '19:channel-1@thread.tacv2;messageid=root-post-1',
          'reply-1',
          'run tool 2',
          'root-post-1'
        ),
        channelActivity('19:channel-1@thread.tacv2', 'reply-2', 'run tool 3', 'root-post-1'),
      ]) {
        const res = await postWebhook(
          server,
          'teams',
          TEAMS_TARGET_ID,
          JSON.stringify(activity),
          TEAMS_HEADERS
        )
        expect(res).toEqual({ status: 200, body: { ok: true } })
      }
      await waitForCount(handoff.received, 3)
      expect(handoff.received.map(item => item.path)).toEqual([
        '/internal/teams/handoff',
        '/internal/teams/handoff',
        '/internal/teams/handoff',
      ])

      const common = {
        mentionedTargetBot: true,
        kind: 'teams.message',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: '19:channel-1@thread.tacv2',
        providerChannelType: 'channel',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        providerTarget: {
          hostRef: 'host-1',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'teams-bot',
        },
      }
      // The root post, its conversation id without the ;messageid= suffix.
      expect(bodyOf('root-post-1')).toEqual({
        ...common,
        content: 'run tool 1',
        providerConversationId: '19:channel-1@thread.tacv2',
        providerThreadRootId: 'root-post-1',
        providerReplyToMessageId: 'root-post-1',
        providerEventId: 'teams:tenant-1:19:channel-1@thread.tacv2:root-post-1',
        providerMessageId: 'root-post-1',
        providerSourceMessageId: 'root-post-1',
      })
      // A reply whose conversation id carries the suffix: the root comes from it.
      expect(bodyOf('reply-1')).toEqual({
        ...common,
        content: 'run tool 2',
        providerConversationId: '19:channel-1@thread.tacv2;messageid=root-post-1',
        providerThreadRootId: 'root-post-1',
        providerReplyToMessageId: 'root-post-1',
        providerEventId: 'teams:tenant-1:19:channel-1@thread.tacv2:reply-1',
        providerMessageId: 'reply-1',
        providerSourceMessageId: 'reply-1',
      })
      // A reply without the suffix: its thread root is its own id, not replyToId,
      // as channel-reader's session thread rule requires ("NEVER
      // providerReplyToMessageId", channel-reader/src/main.ts teamsMessageFromHandoff).
      expect(bodyOf('reply-2')).toEqual({
        ...common,
        content: 'run tool 3',
        providerConversationId: '19:channel-1@thread.tacv2',
        providerThreadRootId: 'reply-2',
        providerReplyToMessageId: 'root-post-1',
        providerEventId: 'teams:tenant-1:19:channel-1@thread.tacv2:reply-2',
        providerMessageId: 'reply-2',
        providerSourceMessageId: 'reply-2',
      })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await handoff.close()
    }
  })

  it('uses_versioned_v1_handoff_discriminants_and_fails_closed_on_skew', async () => {
    // Simulate an older channel-reader pod that ONLY accepts legacy 'slack.message'
    // and 'teams.message', rejecting v1 attachment discriminants with 400.
    const oldChannelReader = await startHandoffReceiver((_path, body) => {
      if (body.kind === 'slack.message' || body.kind === 'teams.message') {
        return { status: 200, body: { ok: true } }
      }
      // The answer the real old channel-reader gives for an unknown handoff kind
      // (origin/dev:channel-reader/src/main.ts:1186,1214).
      return { status: 400, body: { ok: false, error: 'unsupported_handoff_kind' } }
    })

    const cfg = makeConfig(oldChannelReader.urlTemplate)
    const slackTarget: SlackTargetHandoffContext = {
      targetId: SLACK_TARGET_ID,
      hostRef: 'host-1',
      communicationChannelRef: 'channels/slack-app',
      providerWorkspaceId: 'T123',
      replyInThreads: false,
    }
    const teamsTarget: TeamsTargetHandoffContext = {
      targetId: TEAMS_TARGET_ID,
      hostRef: 'host-1',
      communicationChannelRef: 'channels/teams-bot',
      providerWorkspaceId: 'tenant-1',
    }

    try {
      const slackTextCmd = normalizeSlackEventMessage(
        {
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-s69-slack-text',
          event: {
            type: 'message',
            user: 'U123',
            channel: 'C123',
            text: 'hello text only',
            ts: '1710000600.000001',
          },
        },
        { botUserId: 'UBOTID' }
      )!
      const slackAttachCmd = normalizeSlackEventMessage(
        {
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-s69-slack-attach',
          event: {
            type: 'message',
            subtype: 'file_share',
            user: 'U123',
            channel: 'C123',
            text: 'with file',
            ts: '1710000600.000002',
            files: [{ id: 'F_S69_1', name: 'doc.pdf', mimetype: 'application/pdf', size: 100 }],
          },
        },
        { botUserId: 'UBOTID' }
      )!
      const teamsTextCmd = normalizeTeamsMessage({
        type: 'message',
        id: 'teams-s69-text',
        text: 'hello teams text',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        from: { id: 'teams-user-1' },
        conversation: { id: 'a:personal-1', conversationType: 'personal', tenantId: 'tenant-1' },
        channelData: { tenant: { id: 'tenant-1' } },
      })!
      const teamsAttachCmd = normalizeTeamsMessage({
        type: 'message',
        id: 'teams-s69-attach',
        text: 'with file',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        from: { id: 'teams-user-1' },
        conversation: { id: 'a:personal-1', conversationType: 'personal', tenantId: 'tenant-1' },
        channelData: { tenant: { id: 'tenant-1' } },
        attachments: [
          {
            contentType: 'application/vnd.microsoft.teams.file.download.info',
            name: 'doc.pdf',
            content: {
              downloadUrl: 'https://tenant.sharepoint.com/_layouts/15/download.aspx?UniqueId=1',
              uniqueId: 'u-s69-1',
              fileType: 'pdf',
            },
          },
        ],
      })!

      const slackTextRes = await handoffSlackMessageToChannelReader(
        cfg,
        slackTarget,
        slackTextCmd,
        false,
        2500
      )
      const slackAttachRes = await handoffSlackMessageToChannelReader(
        cfg,
        slackTarget,
        slackAttachCmd,
        false,
        2500
      )
      const teamsTextRes = await handoffTeamsMessageToChannelReader(
        cfg,
        teamsTarget,
        teamsTextCmd,
        false
      )
      const teamsAttachRes = await handoffTeamsMessageToChannelReader(
        cfg,
        teamsTarget,
        teamsAttachCmd,
        false
      )

      // Legacy text-only succeeds 200; v1 attachment handoffs fail closed 400 (no silent downgrade)
      expect(slackTextRes).toEqual({ ok: true })
      expect(slackAttachRes).toEqual({
        ok: false,
        status: 400,
        error: 'unsupported_handoff_kind',
        retryable: false,
      })
      expect(teamsTextRes).toEqual({ ok: true })
      expect(teamsAttachRes).toEqual({
        ok: false,
        status: 400,
        error: 'unsupported_handoff_kind',
        retryable: false,
      })
      expect(oldChannelReader.received.map(r => r.body.kind)).toEqual([
        'slack.message',
        'slack.attachment-message.v1',
        'teams.message',
        'teams.attachment-message.v1',
      ])
    } finally {
      await oldChannelReader.close()
    }
  })

  it('emits_no_slack_event_type_for_a_message_an_app_mention_or_a_block_action_T_BR02_a', async () => {
    const handoff = await startHandoffReceiver()
    const cfg = makeConfig(handoff.urlTemplate)
    const slackTarget: SlackTargetHandoffContext = {
      targetId: SLACK_TARGET_ID,
      hostRef: 'host-1',
      communicationChannelRef: 'channels/slack-app',
      providerWorkspaceId: 'T123',
      replyInThreads: false,
    }

    try {
      const plainMessageCmd = normalizeSlackEventMessage(
        {
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-br02-msg-1',
          event: {
            type: 'message',
            user: 'U123',
            channel: 'C123',
            text: 'plain text message',
            ts: '1710000700.000001',
          },
        },
        { botUserId: 'UBOTID' }
      )
      const appMentionCmd = normalizeSlackEventMessage(
        {
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-br02-mention-1',
          authorizations: [{ team_id: 'T123', user_id: 'UBOTID' }],
          event: {
            type: 'app_mention',
            user: 'U123',
            channel: 'C123',
            text: '<@UBOTID> check this',
            ts: '1710000700.000002',
          },
        },
        { botUserId: 'UBOTID' }
      )
      const blockActionCmd = normalizeSlackActionMessage({
        type: 'block_actions',
        trigger_id: 'trigger-br02-1',
        user: { id: 'U123' },
        team: { id: 'T123' },
        channel: { id: 'C123' },
        message: { ts: '1710000700.000003' },
        actions: [{ value: 'tool:a:aaaaaaaaaaaaaaaa' }],
      })

      // #1699: an app_mention gives a command; it shares its post's provider event id with
      // the message copy. The reader hands off both copies, and channel-reader decides
      // whether the event was already accepted.
      expect(appMentionCmd).toMatchObject({ content: 'check this' })
      expect('slackEventType' in appMentionCmd!).toBe(false)
      expect(plainMessageCmd).not.toBeNull()
      expect(blockActionCmd).not.toBeNull()
      expect('slackEventType' in plainMessageCmd!).toBe(false)
      expect('slackEventType' in blockActionCmd!).toBe(false)

      expect(
        await handoffSlackMessageToChannelReader(cfg, slackTarget, plainMessageCmd!, false, 2500)
      ).toEqual({ ok: true })
      expect(
        await handoffSlackMessageToChannelReader(cfg, slackTarget, blockActionCmd!, false, 2500)
      ).toEqual({ ok: true })

      expect(handoff.received).toHaveLength(2)
      expect(handoff.received[0]!.body).toMatchObject({
        kind: 'slack.message',
        content: 'plain text message',
        slackEventKind: 'event_callback',
      })
      expect(handoff.received[1]!.body).toMatchObject({
        kind: 'slack.message',
        slackEventKind: 'block_actions',
      })
      expect('slackEventType' in handoff.received[0]!.body).toBe(false)
      expect('slackEventType' in handoff.received[1]!.body).toBe(false)
    } finally {
      await handoff.close()
    }
  })

  it('ignores_mention_only_posts_and_unhandled_slack_event_callbacks_T_BR14_a', async () => {
    verifySlackTargetSignature.mockImplementation(
      slackTargetAnswer({
        ok: true,
        hostRef: 'host-1',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: false,
        replyOnlyWhenMentioned: true,
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )

    // Direct unit check on normalizeSlackEventMessage:
    // - app_mention with only <@UBOTID> and no files returns null
    // - message with only <@UBOTID>, stripped, and no files returns null
    // - message with empty text and 0 attachments still returns null
    const normalizedMentionOnly = normalizeSlackEventMessage(
      {
        type: 'event_callback',
        team_id: 'T123',
        event_id: 'Ev-br14-unit-mention',
        authorizations: [{ team_id: 'T123', user_id: 'UBOTID' }],
        event: {
          type: 'app_mention',
          user: 'U123',
          channel: 'C123',
          text: '<@UBOTID>',
          ts: '1710000800.000001',
        },
      },
      { botUserId: 'UBOTID' }
    )
    expect(normalizedMentionOnly).toBeNull()
    const normalizedMentionOnlyMessage = normalizeSlackEventMessage(
      {
        type: 'event_callback',
        team_id: 'T123',
        event_id: 'Ev-br14-unit-mention-msg',
        authorizations: [{ team_id: 'T123', user_id: 'UBOTID' }],
        event: {
          type: 'message',
          user: 'U123',
          channel: 'C123',
          text: '<@UBOTID>',
          ts: '1710000800.000003',
        },
      },
      { botUserId: 'UBOTID' }
    )
    expect(normalizedMentionOnlyMessage).toBeNull()
    const normalizedEmptyMessage = normalizeSlackEventMessage(
      {
        type: 'event_callback',
        team_id: 'T123',
        event_id: 'Ev-br14-unit-empty-msg',
        event: {
          type: 'message',
          user: 'U123',
          channel: 'C123',
          text: '',
          ts: '1710000800.000002',
        },
      },
      { botUserId: 'UBOTID' }
    )
    expect(normalizedEmptyMessage).toBeNull()

    const handoff = await startHandoffReceiver()
    const mcpHost = await startHandoffReceiver()
    const server = createServer(makeConfig(handoff.urlTemplate, mcpHost.urlTemplate))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    try {
      // 1) app_mention with mention-only text and no files -> HTTP 200 { ok: true, ignored: true }, no handoff
      const mentionOnlyRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-br14-app-mention-only',
          authorizations: [{ team_id: 'T123', user_id: 'UBOTID' }],
          event: {
            type: 'app_mention',
            user: 'U123',
            channel: 'C123',
            text: '<@UBOTID>',
            ts: '1710000800.000010',
          },
        }),
        SLACK_HEADERS
      )
      expect(mentionOnlyRes).toEqual({ status: 200, body: { ok: true, ignored: true } })

      // 1b) message copy of the same mention-only post, no files -> HTTP 200 { ok: true, ignored: true }, no handoff
      const mentionOnlyMessageRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-br14-message-mention-only',
          authorizations: [{ team_id: 'T123', user_id: 'UBOTID' }],
          event: {
            type: 'message',
            user: 'U123',
            channel: 'C123',
            text: '<@UBOTID>',
            ts: '1710000800.000010',
          },
        }),
        SLACK_HEADERS
      )
      expect(mentionOnlyMessageRes).toEqual({ status: 200, body: { ok: true, ignored: true } })

      // 2) Ignored Slack event_callback (message_changed) -> HTTP 200 { ok: true, ignored: true } (never 400)
      const messageChangedRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-br14-msg-changed',
          event: {
            type: 'message',
            subtype: 'message_changed',
            channel: 'C123',
            ts: '1710000800.000011',
          },
        }),
        SLACK_HEADERS
      )
      expect(messageChangedRes).toEqual({ status: 200, body: { ok: true, ignored: true } })

      // 3) Ignored Slack event_callback (empty-text message without files) -> HTTP 200 { ok: true, ignored: true } (never 400)
      const emptyMsgRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-br14-empty-msg',
          event: {
            type: 'message',
            user: 'U123',
            channel: 'C123',
            text: '',
            ts: '1710000800.000012',
          },
        }),
        SLACK_HEADERS
      )
      expect(emptyMsgRes).toEqual({ status: 200, body: { ok: true, ignored: true } })

      // 4) Liveness witness: url_verification still returns challenge
      const challengeRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'url_verification',
          challenge: 'br14-challenge-token',
        }),
        SLACK_HEADERS
      )
      expect(challengeRes).toEqual({ status: 200, body: { challenge: 'br14-challenge-token' } })

      // 5) Liveness witness: Slack block_actions approval decision still routes to decision handler (not intercepted as ignored)
      const blockActionDecisionRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'block_actions',
          trigger_id: 'trigger-br14-decision',
          user: { id: 'U123' },
          team: { id: 'T123' },
          channel: { id: 'C123' },
          message: { ts: '1710000800.000013' },
          actions: [{ value: 'approve:00000000-0000-4000-8000-000000000001' }],
        }),
        SLACK_HEADERS
      )
      expect(blockActionDecisionRes).toEqual({ status: 200, body: { ok: true } })

      // 6) Liveness witness on the handoff path: a mention with text on the same server is handed off
      const mentionWithTextRes = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-br14-message-mention-text',
          authorizations: [{ team_id: 'T123', user_id: 'UBOTID' }],
          event: {
            type: 'message',
            user: 'U123',
            channel: 'C123',
            text: '<@UBOTID> hello',
            ts: '1710000800.000014',
          },
        }),
        SLACK_HEADERS
      )
      expect(mentionWithTextRes).toEqual({ status: 200, body: { ok: true } })

      await waitForCount(handoff.received, 1)
      await waitForCount(mcpHost.received, 1)

      expect(handoff.received).toHaveLength(1)
      expect(handoff.received[0]!.body).toMatchObject({
        kind: 'slack.message',
        content: 'hello',
        slackEventKind: 'event_callback',
        providerChannelId: 'C123',
        providerMessageTs: '1710000800.000014',
      })
      expect('slackEventType' in handoff.received[0]!.body).toBe(false)
      expect(handoff.received.some(r => r.body.providerMessageTs === '1710000800.000010')).toBe(
        false
      )
      expect(mcpHost.received).toHaveLength(1)
      expect(mcpHost.received[0]!.path).toBe('/v1/runtime/workflow-approvals/decide')
      expect(mcpHost.received[0]!.body).toMatchObject({
        approvalRequestId: '00000000-0000-4000-8000-000000000001',
        decision: 'approve',
        providerIdentity: expect.objectContaining({
          medium: 'slack',
          providerUserId: 'U123',
        }),
      })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await handoff.close()
      await mcpHost.close()
    }
  })

  it('notifies_user_on_unsupported_handoff_kind_during_rolling_upgrade_T_BR17_a', async () => {
    verifySlackTargetSignature.mockImplementation(
      slackTargetAnswer({
        ok: true,
        hostRef: 'host-1',
        communicationChannelRef: 'channels/slack-app',
        providerWorkspaceId: 'T123',
        replyInThreads: true,
        replyOnlyWhenMentioned: false,
        // The thread reply below is in a thread bot A follows alone.
        threadState: 'sole',
        channelName: 'slack-app',
        channelNamespace: 'channels',
      })
    )

    let handoffReply: { status: number; body: unknown } = {
      status: 400,
      body: { ok: false, error: 'unsupported_handoff_kind' },
    }
    const handoff = await startHandoffReceiver(() => handoffReply)
    const server = createServer(makeConfig(handoff.urlTemplate))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    const expectedNotice =
      'File attachments are temporarily unavailable while the assistant service is upgrading. Please resend your message in a moment.'

    try {
      // 1) Slack attachment handoff receiving HTTP 400 unsupported_handoff_kind -> sends Slack upgrade notice
      const slack400Res = await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-br17-slack-400',
          event: {
            type: 'message',
            subtype: 'file_share',
            user: 'U123',
            channel: 'C123',
            text: 'please check',
            ts: '1710000900.000002',
            thread_ts: '1710000900.000001',
            files: [{ id: 'F_BR17_1', name: 'doc.pdf', mimetype: 'application/pdf', size: 100 }],
          },
        }),
        SLACK_HEADERS
      )
      expect(slack400Res).toEqual({ status: 200, body: { ok: true } })

      // 2) Teams attachment handoff receiving HTTP 400 unsupported_handoff_kind -> sends Teams upgrade notice
      const teams400Res = await postWebhook(
        server,
        'teams',
        TEAMS_TARGET_ID,
        JSON.stringify({
          type: 'message',
          id: 'teams-br17-act-400',
          replyToId: 'teams-br17-reply-to',
          text: '<at>evenfire</at> please check',
          recipient: { id: TEAMS_ACTIVITY.botId },
          entities: [teamsMention(TEAMS_ACTIVITY.botId, 'evenfire')],
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
          from: { id: 'teams-user-1' },
          conversation: {
            id: '19:abc@thread.tacv2;messageid=9001',
            conversationType: 'channel',
            tenantId: 'tenant-1',
          },
          channelData: {
            tenant: { id: 'tenant-1' },
            channel: { id: '19:abc@thread.tacv2' },
          },
          attachments: [
            {
              contentType: 'application/vnd.microsoft.teams.file.download.info',
              name: 'doc.pdf',
              content: {
                downloadUrl: 'https://tenant.sharepoint.com/_layouts/15/download.aspx?UniqueId=b17',
                uniqueId: 'u-br17-1',
                fileType: 'pdf',
              },
            },
          ],
        }),
        TEAMS_HEADERS
      )
      expect(teams400Res).toEqual({ status: 200, body: { ok: true } })

      await waitForCount(handoff.received, 2)
      await vi.waitFor(() => {
        expect(sendSlackTargetMessage).toHaveBeenCalledTimes(1)
        expect(sendTeamsTargetMessage).toHaveBeenCalledTimes(1)
      })
      expect(sendSlackTargetMessage).toHaveBeenCalledWith(expect.any(Object), {
        targetId: SLACK_TARGET_ID,
        channelId: 'C123',
        text: `<@U123> ${expectedNotice}`,
        threadTs: '1710000900.000001',
        noticeKind: 'sender_notice',
      })
      expect(sendTeamsTargetMessage).toHaveBeenCalledWith(expect.any(Object), {
        targetId: TEAMS_TARGET_ID,
        conversationId: '19:abc@thread.tacv2',
        threadConversationId: '19:abc@thread.tacv2;messageid=9001',
        replyToId: 'teams-br17-reply-to',
        sourceMessageId: 'teams-br17-act-400',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        text: expectedNotice,
      })

      // 3) HTTP 504 and HTTP 200 do NOT send upgrade notices: the 504 sends the lost-message
      // notice instead, and the 200 sends nothing.
      sendSlackTargetMessage.mockClear()
      sendTeamsTargetMessage.mockClear()

      handoffReply = { status: 504, body: { ok: false, error: 'gateway_timeout' } }
      await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-br17-slack-504',
          event: {
            type: 'message',
            subtype: 'file_share',
            user: 'U123',
            channel: 'C123',
            text: `<@${BOT_USER_ID}> timeout test`,
            ts: '1710000900.000003',
            files: [{ id: 'F_BR17_2', name: 'doc2.pdf', mimetype: 'application/pdf', size: 100 }],
          },
        }),
        SLACK_HEADERS
      )
      await postWebhook(
        server,
        'teams',
        TEAMS_TARGET_ID,
        JSON.stringify({
          type: 'message',
          id: 'teams-br17-act-504',
          text: 'timeout test',
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
          from: { id: 'teams-user-1' },
          conversation: {
            id: 'a:personal-chat-br17',
            conversationType: 'personal',
            tenantId: 'tenant-1',
          },
          channelData: { tenant: { id: 'tenant-1' } },
          attachments: [
            {
              contentType: 'application/vnd.microsoft.teams.file.download.info',
              name: 'doc2.pdf',
              content: {
                downloadUrl: 'https://tenant.sharepoint.com/_layouts/15/download.aspx?UniqueId=b18',
                uniqueId: 'u-br17-2',
                fileType: 'pdf',
              },
            },
          ],
        }),
        TEAMS_HEADERS
      )

      await waitForCount(handoff.received, 4)

      handoffReply = { status: 200, body: { ok: true } }
      await postWebhook(
        server,
        'slack',
        SLACK_TARGET_ID,
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T123',
          event_id: 'Ev-br17-slack-200',
          event: {
            type: 'message',
            subtype: 'file_share',
            user: 'U123',
            channel: 'C123',
            text: `<@${BOT_USER_ID}> ok test`,
            ts: '1710000900.000004',
            files: [{ id: 'F_BR17_3', name: 'doc3.pdf', mimetype: 'application/pdf', size: 100 }],
          },
        }),
        SLACK_HEADERS
      )
      await postWebhook(
        server,
        'teams',
        TEAMS_TARGET_ID,
        JSON.stringify({
          type: 'message',
          id: 'teams-br17-act-200',
          text: 'ok test',
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
          from: { id: 'teams-user-1' },
          conversation: {
            id: 'a:personal-chat-br17',
            conversationType: 'personal',
            tenantId: 'tenant-1',
          },
          channelData: { tenant: { id: 'tenant-1' } },
          attachments: [
            {
              contentType: 'application/vnd.microsoft.teams.file.download.info',
              name: 'doc3.pdf',
              content: {
                downloadUrl: 'https://tenant.sharepoint.com/_layouts/15/download.aspx?UniqueId=b19',
                uniqueId: 'u-br17-3',
                fileType: 'pdf',
              },
            },
          ],
        }),
        TEAMS_HEADERS
      )

      // Liveness witness: all 6 handoff POSTs reached channel-reader (2 x 400, 2 x 504, 2 x 200)
      await waitForCount(handoff.received, 6)
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(handoff.received).toHaveLength(6)
      const lostNotice =
        "Your message may not have reached me. If I don't reply in a minute, send it again."
      expect(sendSlackTargetMessage.mock.calls).toEqual([
        [
          expect.any(Object),
          expect.objectContaining({
            text: `<@U123> ${lostNotice}`,
            threadTs: '1710000900.000003',
          }),
        ],
      ])
      expect(sendTeamsTargetMessage.mock.calls).toEqual([
        [
          expect.any(Object),
          expect.objectContaining({ text: lostNotice, sourceMessageId: 'teams-br17-act-504' }),
        ],
      ])
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await handoff.close()
    }
  })

  // PR01 r8 S207 (R211 (b), X202): extension of T_BR17_a. The reader writes Slack's 200
  // before it sends the upgrade notice, and each notice failure has its warn line.
  it('notifies_user_on_unsupported_handoff_kind_during_rolling_upgrade_T_BR17_a: Slack is answered before the notice is sent', async () => {
    const handoff = await startHandoffReceiver(() => ({
      status: 400,
      body: { ok: false, error: 'unsupported_handoff_kind' },
    }))
    const server = createServer(makeConfig(handoff.urlTemplate))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const warnEntries = (message: string): Record<string, unknown>[] =>
      warnSpy.mock.calls
        .map(call => JSON.parse(String(call[0])) as Record<string, unknown>)
        .filter(entry => entry.msg === message)
    const fileMessage = (eventId: string, ts: string): string =>
      JSON.stringify({
        type: 'event_callback',
        team_id: 'T123',
        event_id: eventId,
        event: {
          type: 'message',
          subtype: 'file_share',
          user: 'U123',
          channel: 'C123',
          // A top-level channel message is acted on only when it mentions bot A.
          text: `<@${BOT_USER_ID}> please check`,
          ts,
          files: [{ id: `F_${eventId}`, name: 'doc.pdf', mimetype: 'application/pdf', size: 100 }],
        },
      })
    const expectedNotice =
      'File attachments are temporarily unavailable while the assistant service is upgrading. Please resend your message in a moment.'

    let releaseNotice!: (value: { ok: true }) => void
    const noticeHeld = new Promise<{ ok: true }>(resolve => {
      releaseNotice = resolve
    })
    try {
      // 1) The notice send is held: Slack's answer is written while it is pending.
      sendSlackTargetMessage.mockImplementationOnce(() => noticeHeld)
      let noticeSettled = false
      void noticeHeld.then(() => {
        noticeSettled = true
      })
      const answer = await Promise.race([
        postWebhook(
          server,
          'slack',
          SLACK_TARGET_ID,
          fileMessage('Ev-s207-held', '1710000910.000001'),
          SLACK_HEADERS
        ),
        new Promise<'no answer'>(resolve => setTimeout(() => resolve('no answer'), 2000)),
      ])
      expect(answer).toEqual({ status: 200, body: { ok: true } })
      expect(noticeSettled).toBe(false)
      // Liveness witness: the notice send started for this delivery.
      await vi.waitFor(() => expect(sendSlackTargetMessage).toHaveBeenCalledTimes(1))
      releaseNotice({ ok: true })
      await noticeHeld
      expect(sendSlackTargetMessage).toHaveBeenCalledTimes(1)
      expect(sendSlackTargetMessage).toHaveBeenCalledWith(expect.any(Object), {
        targetId: SLACK_TARGET_ID,
        channelId: 'C123',
        text: `<@U123> ${expectedNotice}`,
        threadTs: undefined,
        noticeKind: 'sender_notice',
      })

      // 2) A notice send that fails is logged with its status and error.
      sendSlackTargetMessage.mockResolvedValueOnce({
        ok: false,
        status: 502,
        error: 'slack_post_failed',
      })
      expect(
        await postWebhook(
          server,
          'slack',
          SLACK_TARGET_ID,
          fileMessage('Ev-s207-failed', '1710000910.000002'),
          SLACK_HEADERS
        )
      ).toEqual({ status: 200, body: { ok: true } })
      await vi.waitFor(() =>
        expect(warnEntries('slack attachment upgrade notice failed')).toHaveLength(1)
      )
      expect(warnEntries('slack attachment upgrade notice failed')[0]).toMatchObject({
        status: 502,
        error: 'slack_post_failed',
      })

      // 3) A notice send that throws is logged by the error's name.
      sendSlackTargetMessage.mockRejectedValueOnce(new TypeError('socket hang up'))
      expect(
        await postWebhook(
          server,
          'slack',
          SLACK_TARGET_ID,
          fileMessage('Ev-s207-threw', '1710000910.000003'),
          SLACK_HEADERS
        )
      ).toEqual({ status: 200, body: { ok: true } })
      await vi.waitFor(() =>
        expect(warnEntries('slack attachment upgrade notice threw')).toHaveLength(1)
      )
      expect(warnEntries('slack attachment upgrade notice threw')[0]).toMatchObject({
        error: 'TypeError',
      })
      expect(sendSlackTargetMessage).toHaveBeenCalledTimes(3)
      expect(handoff.received.map(item => item.body.kind)).toEqual([
        'slack.attachment-message.v1',
        'slack.attachment-message.v1',
        'slack.attachment-message.v1',
      ])
    } finally {
      releaseNotice({ ok: true })
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await handoff.close()
    }
  })
})
