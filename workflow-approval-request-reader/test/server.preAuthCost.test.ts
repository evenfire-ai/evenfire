import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ReaderConfig } from '../src/config.js'
import { createServer } from '../src/server.js'
import {
  type FakeChannelReader,
  type FakeControlApi,
  type FakeSlackTarget,
  startFakeChannelReader,
  startFakeControlApi,
} from './helpers/fakeBoundaries.js'

/**
 * The reader reads a Slack body before it authenticates it: `slackOpensThread` decides the
 * `opensThread` value it sends to control-api's verify route. Anyone can post a body, so
 * that reading must take time linear in the body. Each body below is the worst input of
 * one reading step, with the text filled to just under the reader's 1 MiB body cap, and
 * control-api answers 401: the request must be refused within the bound.
 */
const BODY_CAP_BYTES = 1024 * 1024
const BOUND_MS = 1000

const TARGET: FakeSlackTarget = {
  targetId: 'slack:pre-auth-cost',
  hostRef: 'host-pre-auth-cost',
  namespace: 'channels',
  name: 'slack-pre-auth-cost',
  botUserId: 'U0BOTA00001',
  providerWorkspaceId: 'T0FIXTURE1',
}

function envelope(text: string): Record<string, unknown> {
  return {
    type: 'event_callback',
    team_id: 'T0FIXTURE1',
    event_id: 'Ev0PREAUTH01',
    event: {
      type: 'message',
      user: 'U0PERSON001',
      channel: 'C0CHANNEL01',
      text,
      ts: '1800000000.000100',
    },
  }
}

/** The JSON bytes of the envelope around a text, without the text itself. */
const ENVELOPE_BYTES = Buffer.byteLength(JSON.stringify(envelope('')))
/** The longest text whose envelope stays under the body cap, with a small margin. */
const TEXT_BUDGET = BODY_CAP_BYTES - ENVELOPE_BYTES - 16

/** `head`, then `unit` repeated while the text fits the budget, then `tail`. */
function filled(head: string, unit: string, tail = ''): string {
  const count = Math.floor((TEXT_BUDGET - head.length - tail.length) / unit.length)
  return head + unit.repeat(count) + tail
}

/** A distinct Slack-shaped user id per index: `U` and eight base-36 digits. */
function distinctId(index: number): string {
  return `U${index.toString(36).toUpperCase().padStart(8, '0')}`
}

function distinctMentions(): string {
  const parts: string[] = []
  let length = 0
  for (let index = 0; ; index += 1) {
    const part = `<@${distinctId(index)}>`
    if (length + part.length > TEXT_BUDGET) break
    parts.push(part)
    length += part.length
  }
  return parts.join('')
}

const LONG_ID = 'A'.repeat(1000)
const N_R54 = 249_000

const BODIES: ReadonlyArray<readonly [string, () => string]> = [
  ['1 (R1): distinct ids', distinctMentions],
  ['2 (R2): open labels, no >', () => filled('', '<@A|')],
  ['3 (R3): one mention, then open labels of the same id', () => filled('<@A>', '<@A|')],
  ['4 (R4, verify regex): one open label, then x', () => filled('<@U0000000A|', 'x')],
  ['5 (R4, target regex): /approve, then a- runs, then !', () => filled('/approve ', 'a-', '!')],
  ['6 (R4, whitespace): one mention, spaces, then x', () => filled('<@U0000000A>', ' ', 'x')],
  [
    '7 (R54): one long id, then its opening repeated',
    () => `<@${'A'.repeat(N_R54)}>${'<@A'.repeat(N_R54)}`,
  ],
  [
    '8 (R55): a 1,000-character id, then near-matches of its opening',
    () => filled(`<@${LONG_ID}>`, `<@${LONG_ID.slice(1)}x`),
  ],
  [
    '9 (R55): a 1,000-character id, then open labels of it',
    () => filled(`<@${LONG_ID}>`, `<@${LONG_ID}|`),
  ],
]

describe('an unauthenticated 1 MiB body is refused within the bound', () => {
  let controlApi: FakeControlApi
  let channelReader: FakeChannelReader
  let reader: http.Server
  let readerUrl: URL

  beforeAll(async () => {
    controlApi = await startFakeControlApi({ slackTargets: [TARGET] })
    controlApi.setSlackVerifyResponse(TARGET.targetId, {
      status: 401,
      body: { error: 'invalid_provider_signature' },
    })
    channelReader = await startFakeChannelReader()
    const cfg: ReaderConfig = {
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
      controlApiToken: 'fixture-control-api-token',
      controlApiTimeoutMs: 4000,
      channelReaderUrlTemplate: channelReader.urlTemplate,
      channelReaderHandoffToken: 'fixture-handoff-token',
      channelReaderHandoffTimeoutMs: 4000,
    }
    reader = createServer(cfg)
    await new Promise<void>(resolve => reader.listen(0, '127.0.0.1', resolve))
    readerUrl = new URL('http://127.0.0.1')
    readerUrl.port = String((reader.address() as AddressInfo).port)
    readerUrl.pathname = `/webhooks/slack/${encodeURIComponent(TARGET.targetId)}`
  })

  afterAll(async () => {
    reader.closeAllConnections()
    await new Promise<void>(resolve => reader.close(() => resolve()))
    await controlApi.close()
    await channelReader.close()
  })

  it.each(BODIES)('body %s', async (_name, build) => {
    const text = build()
    const body = JSON.stringify(envelope(text))
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(BODY_CAP_BYTES)
    // The body is near the cap, so the bound is measured on a full-size input.
    expect(Buffer.byteLength(body)).toBeGreaterThan(BODY_CAP_BYTES - 64 * 1024)
    const verifyRequestsBefore = controlApi.slackVerifyRequests.length

    const started = performance.now()
    const response = await fetch(readerUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
        'x-slack-signature': 'v0=fake-signature',
      },
      body,
    })
    const answer = (await response.json()) as unknown
    const elapsedMs = performance.now() - started

    // Witness: the body was read in full and reached control-api's verify route as a
    // person's message (not refused by the body cap, 413), with a boolean `opensThread`.
    expect({ status: response.status, body: answer }).toEqual({
      status: 401,
      body: { error: 'invalid_provider_signature' },
    })
    const sent = controlApi.slackVerifyRequests.slice(verifyRequestsBefore)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ targetId: TARGET.targetId, botIdentity: 'required' })
    expect(typeof sent[0]!.opensThread).toBe('boolean')
    expect(channelReader.handoffs).toHaveLength(0)

    expect(elapsedMs).toBeLessThan(BOUND_MS)
  })
})
