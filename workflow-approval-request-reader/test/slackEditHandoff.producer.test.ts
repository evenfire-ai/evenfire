import { readFileSync } from 'node:fs'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
// channel-reader's real hand-off server; the module imports only Node built-ins and
// channel-reader's own logger.
import { createChannelReaderHandoffServer } from '../../channel-reader/src/handoffServer.js'
import { startFakeControlApi } from './helpers/fakeBoundaries.js'

/**
 * PR07 S7, reader half (R27, R33). The real reader takes a Slack message and then a
 * `message_changed` edit of it, and posts both hand-offs to channel-reader's real
 * hand-off server. The captured bodies equal the shared vectors, which channel-reader's
 * own test (`channel-reader/src/__tests__/slackEditIdentity.test.ts`, S7 producer
 * vectors) posts to its real hand-off server and ChannelReader. The two halves share
 * the vector file: the reader cannot load ChannelReader, whose module needs
 * channel-reader's own dependencies.
 */
const EDIT_VECTORS = new URL('../../tests/contracts/slack-edit-handoff-vectors.json', import.meta.url)

const BOT = 'U0BOTA00001'
const PERSON = 'U0PERSON001'
const TEAM = 'T0WORKSPACE1'
const CHANNEL = 'C0CHANNEL01'
const ORIGINAL_TS = '1710009100.000001'
const EDITED_TS = '1710009160.000002'
const CLIENT_MSG_ID = '00000000-0000-4000-8000-0000000000e1'

describe('Slack edit hand-off from the real reader (S7, reader half)', () => {
  it('the original and the edit hand-off bodies equal the shared edit vectors', async () => {
    const vectors = JSON.parse(readFileSync(EDIT_VECTORS, 'utf8')) as Record<
      string,
      Record<string, unknown>
    >
    expect(Object.keys(vectors).sort()).toEqual(['editedMessage', 'originalMessage'])

    const received: Array<Record<string, unknown>> = []
    const handoffServer = createChannelReaderHandoffServer(
      {
        handleSlackHandoff: async request => {
          received.push({ ...request })
          return { ok: true }
        },
      },
      'test-token'
    )
    await new Promise<void>(resolve => handoffServer.listen(0, '127.0.0.1', resolve))
    const handoffUrl = new URL('http://127.0.0.1')
    handoffUrl.port = String((handoffServer.address() as AddressInfo).port)

    vi.resetModules()
    const { createServer } = await import('../src/server.js')
    const target = {
      targetId: 'slack:edit-target',
      hostRef: 'test-host',
      namespace: 'channels',
      name: 'bot-a',
      botUserId: BOT,
      providerWorkspaceId: TEAM,
      replyInThreads: true,
    }
    const controlApi = await startFakeControlApi({ slackTargets: [target] })
    const reader: http.Server = createServer({
      port: 0,
      mcpHostBaseUrl: '',
      mcpHostRef: '',
      mcpHostTargets: [],
      enabledMedia: new Set(['slack']),
      mcpHostTimeoutMs: 5000,
      mcpHostMessageTimeoutMs: 120_000,
      rateLimitWindowMs: 60_000,
      rateLimitMaxRequests: 120,
      controlApiBaseUrl: controlApi.baseUrl,
      controlApiToken: 'test-token',
      controlApiTimeoutMs: 4000,
      channelReaderUrlTemplate: handoffUrl.origin,
      channelReaderHandoffToken: 'test-token',
      channelReaderHandoffTimeoutMs: 4000,
    })
    try {
      await new Promise<void>(resolve => reader.listen(0, '127.0.0.1', resolve))
      const readerUrl = new URL('http://127.0.0.1')
      readerUrl.port = String((reader.address() as AddressInfo).port)
      readerUrl.pathname = `/webhooks/slack/${encodeURIComponent(target.targetId)}`
      const postEvent = async (event: Record<string, unknown>, eventId: string) => {
        const response = await fetch(readerUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
            'x-slack-signature': 'v0=fake-signature',
          },
          body: JSON.stringify({
            type: 'event_callback',
            team_id: TEAM,
            api_app_id: 'A0FIXTURE01',
            event_id: eventId,
            event_time: 1710009100,
            authorizations: [{ team_id: TEAM, user_id: BOT, is_bot: true }],
            event,
          }),
        })
        return { status: response.status, body: await response.json() }
      }
      const message = (text: string) => ({
        type: 'message',
        client_msg_id: CLIENT_MSG_ID,
        team: TEAM,
        user: PERSON,
        text,
        ts: ORIGINAL_TS,
      })
      const originalText = `<@${BOT}> please summarise the report`

      const ok = { status: 200, body: { ok: true } }
      expect(
        await postEvent(
          {
            ...message(originalText),
            channel: CHANNEL,
            channel_type: 'channel',
            event_ts: ORIGINAL_TS,
          },
          'Ev0EDITVEC001'
        )
      ).toEqual(ok)
      expect(
        await postEvent(
          {
            type: 'message',
            subtype: 'message_changed',
            hidden: true,
            channel: CHANNEL,
            channel_type: 'channel',
            ts: EDITED_TS,
            event_ts: EDITED_TS,
            message: {
              ...message(`<@${BOT}> please summarise the final report`),
              edited: { user: PERSON, ts: EDITED_TS },
            },
            previous_message: message(originalText),
          },
          'Ev0EDITVEC002'
        )
      ).toEqual(ok)

      // Both hand-offs reached channel-reader's server, which answered 200 to each.
      expect(received).toHaveLength(2)
      expect(received[0]).toEqual(vectors.originalMessage)
      expect(received[1]).toEqual(vectors.editedMessage)
      // The identity channel-reader turns into the Host messageId: the edit identity
      // in the provider event id, `edited.ts` beside the original ts.
      expect(received[1]).toMatchObject({
        providerEventId: `slack:${TEAM}:${CHANNEL}:${ORIGINAL_TS}:edited:${EDITED_TS}`,
        providerMessageTs: ORIGINAL_TS,
        providerMessageEditTs: EDITED_TS,
      })
    } finally {
      reader.closeAllConnections()
      await new Promise<void>(resolve => reader.close(() => resolve()))
      await controlApi.close()
      await new Promise<void>(resolve => handoffServer.close(() => resolve()))
    }
  })
})
