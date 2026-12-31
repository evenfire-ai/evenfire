// The messages a Teams message quotes, in the hand-off to channel-reader, through the real
// server and the real clients. The peers are fakes on loopback ports chosen at run time;
// only the Teams token check is mocked. Quotes of a person, and entities with a missing or
// wrong field, are written by hand: only quotes of the bot were captured.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ReaderConfig } from '../src/config.js'
import { createServer } from '../src/server.js'
import { verifyTeamsAuthorization } from '../src/teamsAuth.js'
import {
  TEAMS_ACTIVITY,
  TEAMS_QUOTE_TAG,
  teamsChannelPost,
  teamsGroupMessage,
  teamsGroupQuoteOfBot,
  teamsOwnMention,
  teamsPersonalMessage,
  teamsQuote,
  teamsQuoteOfBot,
  teamsQuoteOfPerson,
  teamsThreadReply,
} from './fixtures/teamsActivities.js'
import {
  type FakeChannelReader,
  type FakeControlApi,
  startFakeChannelReader,
  startFakeControlApi,
} from './helpers/fakeBoundaries.js'

vi.mock('../src/teamsAuth.js', () => ({
  verifyTeamsAuthorization: vi.fn(),
}))

type Activity = Record<string, unknown>
type Answer = { status: number; body: unknown }

const TARGET_ID = 'teams:quotes-target'
const HOST_REF = 'host-teams-quotes'
const APPROVAL_ID = '00000000-0000-4000-8000-0000000000a1'
const ACCEPTED: Answer = { status: 200, body: { ok: true } }
const IGNORED: Answer = { status: 200, body: { ok: true, ignored: true } }
const BOT = `<at>${TEAMS_ACTIVITY.botName}</at>`
const TEXTS_MAX_BYTES = 64 * 1024

/** The quote of the bot, as the hand-off carries it. */
const QUOTE_OF_BOT = {
  messageId: TEAMS_ACTIVITY.quotedMessageId,
  author: 'this_bot',
  name: TEAMS_ACTIVITY.botName,
  text: 'fixture quoted text',
}

let sequence = 0
/** A new Teams message id; the reader marks each one as seen for its whole process. */
function nextId(): string {
  sequence += 1
  return String(1_700_000_300_000 + sequence)
}

function originOf(running: http.Server): string {
  const url = new URL('http://127.0.0.1')
  url.port = String((running.address() as AddressInfo).port)
  return url.origin
}

let controlApi: FakeControlApi
let channelReader: FakeChannelReader
let mcpHost: http.Server
let server: http.Server
const decisions: Activity[] = []
let consoleWarn: ReturnType<typeof vi.spyOn>

async function post(activity: Activity): Promise<Answer> {
  const response = await fetch(
    `${originOf(server)}/webhooks/teams/${encodeURIComponent(TARGET_ID)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-teams-token' },
      body: JSON.stringify(activity),
    }
  )
  return { status: response.status, body: await response.json() }
}

/** The body channel-reader received for an activity that is handed off. */
async function handedOff(activity: Activity): Promise<Activity> {
  expect(await post(activity)).toEqual(ACCEPTED)
  return vi.waitFor(() => {
    const handoff = channelReader.handoffs.find(
      ({ body }) => body.providerMessageId === activity.id
    )
    if (!handoff) throw new Error('the activity has not been handed off')
    expect(handoff.path).toBe('/internal/teams/handoff')
    return handoff.body
  })
}

beforeAll(async () => {
  controlApi = await startFakeControlApi({
    slackTargets: [],
    teamsTargets: [
      {
        targetId: TARGET_ID,
        hostRef: HOST_REF,
        namespace: 'channels',
        name: 'teams-quotes',
        providerWorkspaceId: TEAMS_ACTIVITY.tenantId,
        appId: 'fixture-app',
      },
    ],
  })
  channelReader = await startFakeChannelReader()
  mcpHost = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    decisions.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Activity)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ success: true }))
  })
  await new Promise<void>(resolve => mcpHost.listen(0, '127.0.0.1', resolve))
  const cfg: ReaderConfig = {
    port: 0,
    mcpHostBaseUrl: '',
    mcpHostRef: '',
    mcpHostTargets: [{ hostRef: HOST_REF, baseUrl: originOf(mcpHost) }],
    enabledMedia: new Set(['teams']),
    mcpHostTimeoutMs: 5000,
    mcpHostMessageTimeoutMs: 5000,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 10_000,
    controlApiBaseUrl: controlApi.baseUrl,
    controlApiToken: 'control-api-test-token',
    controlApiTimeoutMs: 5000,
    channelReaderUrlTemplate: channelReader.urlTemplate,
    channelReaderHandoffToken: 'handoff-test-token',
    channelReaderHandoffTimeoutMs: 5000,
  }
  server = createServer(cfg)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
})

afterAll(async () => {
  for (const running of [server, mcpHost]) {
    running.closeAllConnections()
    await new Promise<void>(resolve => running.close(() => resolve()))
  }
  await controlApi.close()
  await channelReader.close()
})

beforeEach(() => {
  channelReader.handoffs.length = 0
  decisions.length = 0
  controlApi.teamsThreadRequests.length = 0
  controlApi.setTeamsThreadState(TARGET_ID, 'none')
  vi.mocked(verifyTeamsAuthorization).mockReset().mockResolvedValue({ ok: true })
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  consoleWarn.mockRestore()
})

/** A personal message with these entities; it is handed off whatever it quotes. */
const quoting = (...entities: Activity[]): Activity =>
  teamsPersonalMessage({ id: nextId(), text: `${TEAMS_QUOTE_TAG}what do you mean?`, entities })

describe('where a quote is handed off', () => {
  it.each<[string, () => Activity]>([
    [
      'a channel post',
      () =>
        teamsChannelPost({
          id: nextId(),
          text: `${TEAMS_QUOTE_TAG}${BOT} what do you mean?`,
          entities: [teamsQuoteOfBot(), teamsOwnMention()],
        }),
    ],
    [
      'a follow-up in a thread',
      () =>
        teamsThreadReply({
          id: nextId(),
          text: `${TEAMS_QUOTE_TAG}what do you mean?`,
          entities: [teamsQuoteOfBot()],
        }),
    ],
    ['a group chat', () => teamsGroupQuoteOfBot({ id: nextId() })],
    ['a personal chat', () => quoting(teamsQuoteOfBot())],
  ])('%s: the quote goes beside a text that does not hold it', async (_name, build) => {
    controlApi.setTeamsThreadState(TARGET_ID, 'sole')
    const body = await handedOff(build())
    expect(body.content).toBe('what do you mean?')
    expect(body.providerQuotes).toEqual([QUOTE_OF_BOT])
  })

  it('a message without a quote is handed off without the field', async () => {
    const body = await handedOff(teamsGroupMessage({ id: nextId() }))
    expect(body.content).toBe('hello')
    expect(body).not.toHaveProperty('providerQuotes')
  })
})

describe('the author of a quoted message', () => {
  it('is the person who sent the activity', async () => {
    const quote = teamsQuote({
      senderId: TEAMS_ACTIVITY.senderId,
      senderName: TEAMS_ACTIVITY.senderName,
    })
    expect((await handedOff(quoting(quote))).providerQuotes).toEqual([
      { ...QUOTE_OF_BOT, author: 'sender', name: TEAMS_ACTIVITY.senderName },
    ])
  })

  it.each<[string, Activity]>([
    ['another person', { senderId: TEAMS_ACTIVITY.personId, senderName: 'Fixture Quoted Person' }],
    [
      'another bot',
      { senderId: TEAMS_ACTIVITY.otherBotId, senderName: TEAMS_ACTIVITY.otherBotName },
    ],
    ['an unnamed author', { senderId: undefined, senderName: 'Fixture Unknown' }],
  ])('%s: only the message id is sent', async (_name, author) => {
    const body = await handedOff(
      quoting(
        teamsQuote({ ...author, preview: 'fixture private text' }),
        teamsQuote({ messageId: '1700000000051' })
      )
    )
    expect(body.providerQuotes).toEqual([
      { messageId: TEAMS_ACTIVITY.quotedMessageId, author: 'other' },
      { ...QUOTE_OF_BOT, messageId: '1700000000051' },
    ])
    const sent = JSON.stringify(body)
    expect(sent).not.toContain('fixture private text')
    expect(sent).not.toContain(String(author.senderName))
  })
})

describe('the entries of a hand-off', () => {
  it('one per message id, and the first entity of an id counts', async () => {
    const body = await handedOff(
      quoting(
        teamsQuote({ messageId: '1700000000052', preview: 'first' }),
        teamsQuoteOfBot(),
        teamsQuote({ messageId: '1700000000052', preview: 'second' })
      )
    )
    expect(body.providerQuotes).toEqual([
      { ...QUOTE_OF_BOT, messageId: '1700000000052', text: 'first' },
      QUOTE_OF_BOT,
    ])
  })

  it('an entity without a usable message id stays an entry of its own', async () => {
    const body = await handedOff(
      quoting(
        teamsQuote({ messageId: undefined }),
        teamsQuote({ messageId: 1_700_000_000_050 }),
        teamsQuote({ messageId: '' }),
        { type: 'quotedReply' },
        teamsQuoteOfBot()
      )
    )
    const unidentified = { messageId: '', author: 'other' }
    expect(body.providerQuotes).toEqual([
      unidentified,
      unidentified,
      unidentified,
      unidentified,
      QUOTE_OF_BOT,
    ])
  })

  it('a message id is sent as Teams wrote it', async () => {
    const body = await handedOff(quoting(teamsQuote({ messageId: ' not-digits ' })))
    expect(body.providerQuotes).toEqual([{ ...QUOTE_OF_BOT, messageId: ' not-digits ' }])
  })

  it.each<[string, unknown]>([
    ['missing', undefined],
    ['blank', ' '],
    ['not a string', { text: 'fixture' }],
  ])('a text that is %s is left out, and the quote stays', async (_name, preview) => {
    const body = await handedOff(quoting(teamsQuote({ preview })))
    expect(body.providerQuotes).toEqual([
      {
        messageId: TEAMS_ACTIVITY.quotedMessageId,
        author: 'this_bot',
        name: TEAMS_ACTIVITY.botName,
      },
    ])
  })

  it('more than 50 quotes are all sent, for channel-reader to count', async () => {
    const quotes = Array.from({ length: 51 }, (_value, index) =>
      teamsQuote({ messageId: String(1_700_000_001_000 + index) })
    )
    expect((await handedOff(quoting(...quotes))).providerQuotes).toHaveLength(51)
  })
})

describe('the size of the quoted texts', () => {
  const quoteOf = (index: number, preview: string): Activity =>
    teamsQuote({ messageId: String(1_700_000_002_000 + index), preview })
  const textsOf = (body: Activity): unknown[] =>
    (body.providerQuotes as Activity[]).map(quote => quote.text ?? null)

  it('texts of exactly 64 KiB as JSON are all sent, and one byte more is not', async () => {
    // Each text costs its bytes and the two quotation marks of its JSON.
    const half = 'a'.repeat(TEXTS_MAX_BYTES / 2 - 2)
    expect(textsOf(await handedOff(quoting(quoteOf(1, half), quoteOf(2, half))))).toEqual([
      half,
      half,
    ])
    expect(textsOf(await handedOff(quoting(quoteOf(1, half), quoteOf(2, `${half}a`))))).toEqual([
      half,
      null,
    ])
  })

  it.each([
    // Fewer than 64 Ki characters, and more than 64 KiB in UTF-8.
    ['a character of several bytes', 'é'],
    // One byte in the text, two in its JSON.
    ['a character that JSON escapes', '\n'],
  ])('%s counts with the bytes it takes in the hand-off', async (_name, character) => {
    const long = `a${character.repeat(TEXTS_MAX_BYTES / 2)}`
    expect(textsOf(await handedOff(quoting(quoteOf(1, long), quoteOf(2, 'short'))))).toEqual([
      null,
      'short',
    ])
  })

  it('a text that does not fit leaves its entry, and a later shorter one still fits', async () => {
    const large = 'a'.repeat(40 * 1024)
    const body = await handedOff(
      quoting(quoteOf(1, large), quoteOf(2, large), quoteOf(3, 'short'), teamsQuoteOfPerson())
    )
    expect(textsOf(body)).toEqual([large, null, 'short', null])
    expect(body.providerQuotes).toContainEqual({
      messageId: '1700000002002',
      author: 'this_bot',
      name: TEAMS_ACTIVITY.botName,
    })
  })
})

describe('what a quote does not decide', () => {
  it('a message with only a quote is ignored', async () => {
    const onlyQuote = teamsGroupQuoteOfBot({ id: nextId(), text: TEAMS_QUOTE_TAG })
    expect(await post(onlyQuote)).toEqual(IGNORED)

    // Witness: the same quote with a text is handed off, and it is the only hand-off.
    const witness = teamsGroupQuoteOfBot({ id: nextId() })
    expect((await handedOff(witness)).providerQuotes).toEqual([QUOTE_OF_BOT])
    expect(channelReader.handoffs.map(({ body }) => body.providerMessageId)).toEqual([witness.id])
  })

  it('a decision typed over a quote is submitted without the quote', async () => {
    const typed = teamsGroupQuoteOfBot({
      id: nextId(),
      text: `${TEAMS_QUOTE_TAG}deny:${APPROVAL_ID}`,
    })
    expect(await post(typed)).toEqual(ACCEPTED)
    await vi.waitFor(() => expect(decisions).toHaveLength(1))
    expect(decisions[0]).toMatchObject({ approvalRequestId: APPROVAL_ID, decision: 'deny' })
    expect(JSON.stringify(decisions[0])).not.toContain('fixture quoted text')
    expect(channelReader.handoffs).toEqual([])
  })

  it('a decision that only the quoted text holds is not taken', async () => {
    const body = await handedOff(quoting(teamsQuote({ preview: `deny:${APPROVAL_ID}` })))
    expect(body.content).toBe('what do you mean?')
    expect(body.providerQuotes).toEqual([{ ...QUOTE_OF_BOT, text: `deny:${APPROVAL_ID}` }])
    expect(decisions).toEqual([])
  })
})
