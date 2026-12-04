import { readFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReaderConfig } from '../src/config.js'

vi.mock('../src/controlApiClient.js', () => ({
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

const SLACK_TARGET_ID = 'slack:admission-target'
const HANDOFF_TOKEN = 'fixture-handoff-token'
const SLACK_HEADERS = {
  'x-slack-request-timestamp': '1710000000',
  'x-slack-signature': 'v0=fixture-signature',
}
const BOT = 'UBOTID'

type CapturedHandoff = { path: string; body: Record<string, unknown> }

async function startHandoffReceiver(): Promise<{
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
      received.push({ path: req.url || '/', body: parsed })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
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

function makeConfig(channelReaderUrlTemplate: string, mcpHostBaseUrl: string): ReaderConfig {
  return {
    port: 0,
    mcpHostBaseUrl,
    mcpHostRef: 'test-host',
    mcpHostTargets: [{ hostRef: 'test-host', baseUrl: mcpHostBaseUrl }],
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

async function postSlack(
  server: http.Server,
  envelope: Record<string, unknown>
): Promise<{ status: number; body: unknown }> {
  const { port } = server.address() as AddressInfo
  const response = await fetch(
    `http://127.0.0.1:${port}/webhooks/slack/${encodeURIComponent(SLACK_TARGET_ID)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...SLACK_HEADERS },
      body: JSON.stringify(envelope),
    }
  )
  return { status: response.status, body: await response.json() }
}

async function waitForCount(items: unknown[], expected: number): Promise<void> {
  await vi.waitFor(() => {
    expect(items.length).toBeGreaterThanOrEqual(expected)
  })
}

// ---------------------------------------------------------------------------
// Envelope builder. Each shape's key set was written by hand to match Slack Events API
// deliveries as the author observed them. No capture file is committed, so the
// repository cannot verify these shapes. Every id, name, URL and text below is generic.
// ---------------------------------------------------------------------------

type Ids = { eventId: string; ts: string; clientMsgId: string }

let sequence = 0
function nextIds(): Ids {
  sequence += 1
  const n = String(sequence).padStart(6, '0')
  return {
    eventId: `Ev0ADMIT${n}`,
    ts: `1710005000.${n}`,
    clientMsgId: `00000000-0000-4000-8000-${n.padStart(12, '0')}`,
  }
}

type Shape =
  | 'message'
  | 'thread_reply'
  | 'file_share'
  | 'app_mention'
  | 'app_mention_files'
  | 'message_changed'
  | 'me_message'
  | 'channel_join'
  | 'bot_message'
  | 'thread_broadcast'
  | 'app_mention_thread_broadcast'

// Authorization entry as observed: the app's bot user in the target's workspace.
const AUTH_BOT = {
  enterprise_id: null,
  is_bot: true,
  is_enterprise_install: false,
  team_id: 'T123',
  user_id: BOT,
}
// Not observed: every observed delivery carried authorizations[].user_id.
const AUTH_WITHOUT_USER_ID = {
  enterprise_id: null,
  is_bot: true,
  is_enterprise_install: false,
  team_id: 'T123',
}
// Not observed: an authorization entry without the is_bot key.
const AUTH_WITHOUT_IS_BOT = {
  enterprise_id: null,
  is_enterprise_install: false,
  team_id: 'T123',
  user_id: BOT,
}
// Not observed: the only authorization belongs to another workspace and its bot.
const AUTH_FOREIGN_TEAM = {
  enterprise_id: null,
  is_bot: true,
  is_enterprise_install: false,
  team_id: 'T0FOREIGN',
  user_id: 'U0FOREIGNBOT',
}
// An authorization of the target's workspace whose user is not a bot.
const AUTH_NOT_BOT = {
  enterprise_id: null,
  is_bot: false,
  is_enterprise_install: false,
  team_id: 'T123',
  user_id: 'U0HUMAN01',
}

function richTextBlocks(text: string): Array<Record<string, unknown>> {
  const elements: Array<Record<string, string>> = []
  for (const part of text.split(/(<@[A-Z0-9]+>)/)) {
    if (!part) continue
    const mention = /^<@([A-Z0-9]+)>$/.exec(part)
    elements.push(mention ? { type: 'user', user_id: mention[1]! } : { type: 'text', text: part })
  }
  return [
    {
      type: 'rich_text',
      block_id: 'blk01',
      elements: [{ type: 'rich_text_section', elements }],
    },
  ]
}

function slackFile(
  id: string,
  name: string,
  size: number,
  options: { starred?: boolean } = {}
): Record<string, unknown> {
  return {
    created: 1710000000,
    display_as_bot: false,
    edit_link: `https://fixture-workspace.slack.com/files/U123/${id}/${name}/edit`,
    editable: true,
    external_type: '',
    file_access: 'visible',
    filetype: 'text',
    has_rich_preview: false,
    id,
    is_external: false,
    is_modified_by_ai: false,
    is_public: false,
    ...(options.starred !== undefined ? { is_starred: options.starred } : {}),
    lines: 1,
    lines_more: 0,
    mimetype: 'text/plain',
    mode: 'snippet',
    name,
    permalink: `https://fixture-workspace.slack.com/files/U123/${id}/${name}`,
    permalink_public: `https://slack-files.com/T123-${id}-fixture`,
    pretty_type: 'Plain Text',
    preview: 'fixture text',
    preview_highlight: '<div>fixture text</div>',
    preview_is_truncated: false,
    public_url_shared: false,
    size,
    skipped_shares: true,
    timestamp: 1710000000,
    title: name,
    url_private: `https://files.slack.com/files-pri/T123-${id}/${name}`,
    url_private_download: `https://files.slack.com/files-pri/T123-${id}/download/${name}`,
    user: 'U123',
    user_team: 'T123',
    username: '',
  }
}

function twoFiles(options: { starred?: boolean } = {}): Array<Record<string, unknown>> {
  return [
    slackFile('F0FIXTURE01', 'notes.txt', 12, options),
    slackFile('F0FIXTURE02', 'summary.txt', 18, options),
  ]
}

// Thread root as observed inside a thread_broadcast event; the app_mention copy's root
// also carries `subscribed`.
function threadRoot(threadTs: string, appMention: boolean): Record<string, unknown> {
  return {
    blocks: richTextBlocks('thread root'),
    client_msg_id: '00000000-0000-4000-8000-0000000000f0',
    edited: { user: 'U123', ts: '1710004000.000002' },
    is_locked: false,
    latest_reply: '1710004000.000003',
    reply_count: 1,
    reply_users: ['U123'],
    reply_users_count: 1,
    ...(appMention ? { subscribed: false } : {}),
    team: 'T123',
    text: 'thread root',
    thread_ts: threadTs,
    ts: threadTs,
    type: 'message',
    user: 'U123',
  }
}

function slackEvent(input: {
  shape: Shape
  channel: string
  text: string
  ids: Ids
  files?: Array<Record<string, unknown>>
  threadTs?: string
  edited?: boolean
}): Record<string, unknown> {
  const { shape, channel, text, ids } = input
  // DM channel type was not observed.
  const channelType = channel.startsWith('D') ? 'im' : channel.startsWith('G') ? 'group' : 'channel'
  const base = {
    blocks: richTextBlocks(text),
    channel,
    client_msg_id: ids.clientMsgId,
    event_ts: ids.ts,
    text,
    ts: ids.ts,
    user: 'U123',
  }
  const message = { ...base, channel_type: channelType, team: 'T123', type: 'message' }
  switch (shape) {
    case 'message':
      return message
    case 'thread_reply':
      return { ...message, parent_user_id: 'U123', thread_ts: input.threadTs ?? '1710004000.000001' }
    case 'file_share':
      return {
        ...base,
        channel_type: channelType,
        display_as_bot: false,
        files: input.files ?? twoFiles(),
        subtype: 'file_share',
        type: 'message',
        upload: false,
      }
    case 'app_mention':
      return {
        ...base,
        team: 'T123',
        type: 'app_mention',
        ...(input.edited ? { edited: { user: 'U123', ts: '1710005999.000001' } } : {}),
      }
    case 'app_mention_files':
      return {
        ...base,
        display_as_bot: false,
        files: input.files ?? twoFiles({ starred: false }),
        type: 'app_mention',
        upload: false,
      }
    case 'message_changed':
      return {
        channel,
        channel_type: channelType,
        event_ts: ids.ts,
        hidden: true,
        message: {
          ...message,
          edited: { user: 'U123', ts: ids.ts },
          ts: '1710004000.000009',
        },
        previous_message: { ...message, ts: '1710004000.000009' },
        subtype: 'message_changed',
        ts: ids.ts,
        type: 'message',
      }
    case 'me_message':
      // Not observed: Slack sends /me posts as subtype me_message.
      return { ...message, subtype: 'me_message' }
    case 'channel_join':
      // Not observed.
      return { ...message, subtype: 'channel_join' }
    case 'bot_message':
      // Not observed: a post made by an app carries bot_id.
      return { ...message, bot_id: 'B0FIXTURE01' }
    case 'thread_broadcast': {
      // A thread reply also sent to the channel, as observed: no `team` on the event.
      const threadTs = input.threadTs ?? '1710004000.000001'
      return {
        ...base,
        channel_type: channelType,
        // Not observed: files on a reply also sent to the channel.
        ...(input.files ? { files: input.files } : {}),
        root: threadRoot(threadTs, false),
        subtype: 'thread_broadcast',
        thread_ts: threadTs,
        type: 'message',
      }
    }
    case 'app_mention_thread_broadcast': {
      // The app_mention copy of the same reply, as observed: same subtype, no `team`.
      const threadTs = input.threadTs ?? '1710004000.000001'
      return {
        ...base,
        root: threadRoot(threadTs, true),
        subtype: 'thread_broadcast',
        thread_ts: threadTs,
        type: 'app_mention',
      }
    }
  }
}

function slackEnvelope(input: {
  shape: Shape
  channel: string
  text: string
  ids: Ids
  files?: Array<Record<string, unknown>>
  threadTs?: string
  edited?: boolean
  authorizations?: Array<Record<string, unknown>>
}): Record<string, unknown> {
  const isAppMention =
    input.shape === 'app_mention' ||
    input.shape === 'app_mention_files' ||
    input.shape === 'app_mention_thread_broadcast'
  return {
    api_app_id: 'A0FIXTURE01',
    authorizations: input.authorizations ?? [AUTH_BOT],
    // Deliveries of app_mention events were observed without the two context_* keys.
    ...(isAppMention ? {} : { context_enterprise_id: null, context_team_id: 'T123' }),
    event: slackEvent(input),
    event_context: '4-fixture-event-context',
    event_id: input.ids.eventId,
    event_time: 1710005000,
    is_ext_shared_channel: false,
    team_id: 'T123',
    token: 'fixture-verification-token',
    type: 'event_callback',
  }
}

function attachmentCount(body: Record<string, unknown>): number {
  return Array.isArray(body.attachments) ? body.attachments.length : 0
}

// ---------------------------------------------------------------------------
// Harness: one webhook server and one Channel Reader handoff receiver per case.
// ---------------------------------------------------------------------------

let createServer: typeof import('../src/server.js').createServer
let verifySlackTargetSignature: ReturnType<typeof vi.fn>

beforeEach(async () => {
  vi.clearAllMocks()
  ;({ createServer } = await import('../src/server.js'))
  const controlApi = await import('../src/controlApiClient.js')
  verifySlackTargetSignature = vi.mocked(controlApi.verifySlackTargetSignature)
  vi.mocked(controlApi.sendSlackTargetMessage).mockResolvedValue({ ok: true })
})

afterEach(() => {
  vi.restoreAllMocks()
})

// The target is resolved on every webhook request, so a case can switch the mode
// between two posts on the same server.
function setTargetMode(replyOnlyWhenMentioned: boolean): void {
  verifySlackTargetSignature.mockResolvedValue({
    ok: true,
    hostRef: 'test-host',
    communicationChannelRef: 'channels/slack-cc',
    providerWorkspaceId: 'T123',
    replyInThreads: false,
    replyOnlyWhenMentioned,
    channelName: 'slack-cc',
    channelNamespace: 'channels',
  })
}

async function withServer(
  replyOnlyWhenMentioned: boolean,
  run: (ctx: { server: http.Server; received: CapturedHandoff[] }) => Promise<void>
): Promise<void> {
  setTargetMode(replyOnlyWhenMentioned)
  const handoff = await startHandoffReceiver()
  const mcpHost = await startHandoffReceiver()
  const server = createServer(makeConfig(handoff.urlTemplate, mcpHost.urlTemplate))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await run({ server, received: handoff.received })
    expect(mcpHost.received).toHaveLength(0)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await handoff.close()
    await mcpHost.close()
  }
}

type Post = { envelope: Record<string, unknown>; answer: 'ok' | 'ignored'; ts: string }

type AdmissionRow = {
  title: string
  replyOnlyWhenMentioned: boolean
  channel: string
  posts: () => Post[]
  admitted: null | {
    kind: 'slack.message' | 'slack.attachment-message.v1'
    content: string
    attachments: number
    threadTs?: string
  }
}

function post(
  answer: Post['answer'],
  input: Omit<Parameters<typeof slackEnvelope>[0], 'ids'>,
  ids: Ids = nextIds()
): Post {
  return { envelope: slackEnvelope({ ...input, ids }), answer, ts: ids.ts }
}

// The message the target admits on the same server, posted after every refused envelope:
// a plain message when no mention is required or in a DM, a message that mentions the bot
// in a mention-gated channel.
function livenessPost(replyOnlyWhenMentioned: boolean, channel: string): Post & { content: string } {
  const mentionGated = replyOnlyWhenMentioned && !channel.startsWith('D')
  const text = mentionGated ? `<@${BOT}> liveness check` : 'liveness check'
  return { ...post('ok', { shape: 'message', channel, text }), content: 'liveness check' }
}

const M0 = false
const M1 = true

const ADMISSION_ROWS: AdmissionRow[] = [
  // Mention not required.
  {
    title: 'no mention required, channel, message: one handoff, text kept',
    replyOnlyWhenMentioned: M0,
    channel: 'C123',
    posts: () => [post('ok', { shape: 'message', channel: 'C123', text: 'hello world' })],
    admitted: { kind: 'slack.message', content: 'hello world', attachments: 0 },
  },
  {
    title: 'no mention required, private channel, message: one handoff, text kept',
    replyOnlyWhenMentioned: M0,
    channel: 'G123',
    posts: () => [post('ok', { shape: 'message', channel: 'G123', text: 'hello world' })],
    admitted: { kind: 'slack.message', content: 'hello world', attachments: 0 },
  },
  {
    title: 'no mention required, channel, message that mentions the bot: mention kept',
    replyOnlyWhenMentioned: M0,
    channel: 'C123',
    posts: () => [post('ok', { shape: 'message', channel: 'C123', text: `<@${BOT}> hello` })],
    admitted: { kind: 'slack.message', content: `<@${BOT}> hello`, attachments: 0 },
  },
  {
    title: 'no mention required, channel, file_share with two files: attachment handoff',
    replyOnlyWhenMentioned: M0,
    channel: 'C123',
    posts: () => [post('ok', { shape: 'file_share', channel: 'C123', text: 'see files' })],
    admitted: { kind: 'slack.attachment-message.v1', content: 'see files', attachments: 2 },
  },
  {
    title: 'no mention required, channel, message_changed: refused',
    replyOnlyWhenMentioned: M0,
    channel: 'C123',
    posts: () => [post('ignored', { shape: 'message_changed', channel: 'C123', text: 'edited' })],
    admitted: null,
  },
  {
    title: 'no mention required, channel, message with bot_id: refused',
    replyOnlyWhenMentioned: M0,
    channel: 'C123',
    posts: () => [post('ignored', { shape: 'bot_message', channel: 'C123', text: 'from an app' })],
    admitted: null,
  },
  {
    title: 'no mention required, channel, channel_join: refused',
    replyOnlyWhenMentioned: M0,
    channel: 'C123',
    posts: () => [post('ignored', { shape: 'channel_join', channel: 'C123', text: 'joined' })],
    admitted: null,
  },
  {
    title: 'no mention required, channel, app_mention: refused',
    replyOnlyWhenMentioned: M0,
    channel: 'C123',
    posts: () => [post('ignored', { shape: 'app_mention', channel: 'C123', text: `<@${BOT}> hola` })],
    admitted: null,
  },
  {
    title: 'no mention required, private channel, app_mention: refused',
    replyOnlyWhenMentioned: M0,
    channel: 'G123',
    posts: () => [post('ignored', { shape: 'app_mention', channel: 'G123', text: `<@${BOT}> hola` })],
    admitted: null,
  },
  {
    title: 'no mention required, DM, app_mention: refused',
    replyOnlyWhenMentioned: M0,
    channel: 'D123',
    posts: () => [post('ignored', { shape: 'app_mention', channel: 'D123', text: `<@${BOT}> hola` })],
    admitted: null,
  },
  {
    title: 'no mention required, channel, edited app_mention: refused',
    replyOnlyWhenMentioned: M0,
    channel: 'C123',
    posts: () => [
      post('ignored', {
        shape: 'app_mention',
        channel: 'C123',
        text: `<@${BOT}> hola edited`,
        edited: true,
      }),
    ],
    admitted: null,
  },
  {
    title: 'no mention required, DM, message: one handoff, text kept',
    replyOnlyWhenMentioned: M0,
    channel: 'D123',
    posts: () => [post('ok', { shape: 'message', channel: 'D123', text: 'hello' })],
    admitted: { kind: 'slack.message', content: 'hello', attachments: 0 },
  },

  // Mention required.
  {
    title: 'mention required, channel, message with a leading bot mention: mention stripped',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => [post('ok', { shape: 'message', channel: 'C123', text: `<@${BOT}> hola` })],
    admitted: { kind: 'slack.message', content: 'hola', attachments: 0 },
  },
  {
    title: 'mention required, channel, message with a trailing bot mention: mention stripped',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => [post('ok', { shape: 'message', channel: 'C123', text: `hola <@${BOT}>` })],
    admitted: { kind: 'slack.message', content: 'hola', attachments: 0 },
  },
  {
    title: 'mention required, private channel, message with a leading bot mention: mention stripped',
    replyOnlyWhenMentioned: M1,
    channel: 'G123',
    posts: () => [post('ok', { shape: 'message', channel: 'G123', text: `<@${BOT}> hola` })],
    admitted: { kind: 'slack.message', content: 'hola', attachments: 0 },
  },
  {
    title: 'mention required, private channel, message with a trailing bot mention: mention stripped',
    replyOnlyWhenMentioned: M1,
    channel: 'G123',
    posts: () => [post('ok', { shape: 'message', channel: 'G123', text: `hola <@${BOT}>` })],
    admitted: { kind: 'slack.message', content: 'hola', attachments: 0 },
  },
  {
    title: 'mention required, channel, thread reply with a bot mention: stripped, thread kept',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => [
      post('ok', {
        shape: 'thread_reply',
        channel: 'C123',
        text: `<@${BOT}> hola`,
        threadTs: '1710004000.000001',
      }),
    ],
    admitted: {
      kind: 'slack.message',
      content: 'hola',
      attachments: 0,
      threadTs: '1710004000.000001',
    },
  },
  {
    title: 'mention required, channel, file_share whose text is only the bot mention: files, empty content',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => [post('ok', { shape: 'file_share', channel: 'C123', text: `<@${BOT}>` })],
    admitted: { kind: 'slack.attachment-message.v1', content: '', attachments: 2 },
  },
  {
    title: 'mention required, private channel, file_share with a bot mention and text: stripped',
    replyOnlyWhenMentioned: M1,
    channel: 'G123',
    posts: () => [post('ok', { shape: 'file_share', channel: 'G123', text: `<@${BOT}> look` })],
    admitted: { kind: 'slack.attachment-message.v1', content: 'look', attachments: 2 },
  },
  {
    title: 'mention required, channel, message without a mention: refused',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => [post('ignored', { shape: 'message', channel: 'C123', text: 'hello no mention' })],
    admitted: null,
  },
  {
    title: 'mention required, channel, /approve without a mention: one handoff, text kept',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => [post('ok', { shape: 'message', channel: 'C123', text: '/approve' })],
    admitted: { kind: 'slack.message', content: '/approve', attachments: 0 },
  },
  {
    title: 'mention required, channel, /deny without a mention: one handoff, text kept',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => [post('ok', { shape: 'message', channel: 'C123', text: '/deny' })],
    admitted: { kind: 'slack.message', content: '/deny', attachments: 0 },
  },
  {
    title: 'mention required, channel, app_mention: refused',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => [post('ignored', { shape: 'app_mention', channel: 'C123', text: `<@${BOT}> hola` })],
    admitted: null,
  },
  {
    title: 'mention required, private channel, app_mention: refused',
    replyOnlyWhenMentioned: M1,
    channel: 'G123',
    posts: () => [post('ignored', { shape: 'app_mention', channel: 'G123', text: `<@${BOT}> hola` })],
    admitted: null,
  },
  {
    title: 'mention required, channel, app_mention with files: refused',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => [
      post('ignored', { shape: 'app_mention_files', channel: 'C123', text: `<@${BOT}> look` }),
    ],
    admitted: null,
  },
  {
    title: 'mention required, channel, post that is only the bot mention: message and app_mention refused',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => {
      const message = nextIds()
      const appMention = { ...nextIds(), ts: message.ts, clientMsgId: message.clientMsgId }
      return [
        post('ignored', { shape: 'message', channel: 'C123', text: `<@${BOT}>` }, message),
        post('ignored', { shape: 'app_mention', channel: 'C123', text: `<@${BOT}>` }, appMention),
      ]
    },
    admitted: null,
  },
  {
    title: 'mention required, channel, no authorization user id, leading mention: message admitted, app_mention refused',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => {
      const message = nextIds()
      const appMention = { ...nextIds(), ts: message.ts, clientMsgId: message.clientMsgId }
      const authorizations = [AUTH_WITHOUT_USER_ID]
      return [
        post(
          'ignored',
          { shape: 'app_mention', channel: 'C123', text: `<@${BOT}> hola`, authorizations },
          appMention
        ),
        post(
          'ok',
          { shape: 'message', channel: 'C123', text: `<@${BOT}> hola`, authorizations },
          message
        ),
      ]
    },
    admitted: { kind: 'slack.message', content: 'hola', attachments: 0 },
  },
  {
    title: 'mention required, channel, no authorization user id, trailing mention: refused',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => [
      post('ignored', {
        shape: 'message',
        channel: 'C123',
        text: `hola <@${BOT}>`,
        authorizations: [AUTH_WITHOUT_USER_ID],
      }),
    ],
    admitted: null,
  },
  {
    title: 'mention required, channel, authorization without is_bot, trailing mention: mention stripped',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => [
      post('ok', {
        shape: 'message',
        channel: 'C123',
        text: `hola <@${BOT}>`,
        authorizations: [AUTH_WITHOUT_IS_BOT],
      }),
    ],
    admitted: { kind: 'slack.message', content: 'hola', attachments: 0 },
  },
  {
    title: 'mention required, channel, message_changed with a bot mention: refused',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => [
      post('ignored', { shape: 'message_changed', channel: 'C123', text: `<@${BOT}> edited` }),
    ],
    admitted: null,
  },
  {
    title: 'mention required, channel, me_message with a bot mention: refused',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => [post('ignored', { shape: 'me_message', channel: 'C123', text: `<@${BOT}> waves` })],
    admitted: null,
  },
  {
    title: 'mention required, DM, message with a bot mention: one handoff, text kept',
    replyOnlyWhenMentioned: M1,
    channel: 'D123',
    posts: () => [post('ok', { shape: 'message', channel: 'D123', text: `<@${BOT}> hello` })],
    admitted: { kind: 'slack.message', content: `<@${BOT}> hello`, attachments: 0 },
  },
  {
    title: 'mention required, DM, message without a mention: one handoff, text kept',
    replyOnlyWhenMentioned: M1,
    channel: 'D123',
    posts: () => [post('ok', { shape: 'message', channel: 'D123', text: 'hello' })],
    admitted: { kind: 'slack.message', content: 'hello', attachments: 0 },
  },
  {
    title: 'mention required, DM, file_share: attachment handoff, text kept',
    replyOnlyWhenMentioned: M1,
    channel: 'D123',
    posts: () => [post('ok', { shape: 'file_share', channel: 'D123', text: 'see files' })],
    admitted: { kind: 'slack.attachment-message.v1', content: 'see files', attachments: 2 },
  },
  {
    title: 'mention required, DM, app_mention: refused',
    replyOnlyWhenMentioned: M1,
    channel: 'D123',
    posts: () => [post('ignored', { shape: 'app_mention', channel: 'D123', text: `<@${BOT}> hola` })],
    admitted: null,
  },
  {
    // Not observed: no delivery of an app_mention in a DM was observed. The row above is
    // refused by normalizeSlackMessage; this one carries `edited`, passes it and reaches
    // the DM branch of slackCanUseEvent.
    title: 'mention required, DM, edited app_mention: refused',
    replyOnlyWhenMentioned: M1,
    channel: 'D123',
    posts: () => [
      post('ignored', {
        shape: 'app_mention',
        channel: 'D123',
        text: `<@${BOT}> hola edited`,
        edited: true,
      }),
    ],
    admitted: null,
  },
  {
    title: 'mention required, channel, retry of the same envelope: one handoff',
    replyOnlyWhenMentioned: M1,
    channel: 'C123',
    posts: () => {
      const first = post('ok', { shape: 'message', channel: 'C123', text: `<@${BOT}> hola` })
      return [first, { ...first, answer: 'ignored' }]
    },
    admitted: { kind: 'slack.message', content: 'hola', attachments: 0 },
  },
]

describe('admission table: mode × channel × event × subtype × bot id', () => {
  it.each(ADMISSION_ROWS)('$title', async row => {
    await withServer(row.replyOnlyWhenMentioned, async ({ server, received }) => {
      const posts = row.posts()
      for (const item of posts) {
        expect(await postSlack(server, item.envelope)).toEqual({
          status: 200,
          body: item.answer === 'ok' ? { ok: true } : { ok: true, ignored: true },
        })
      }

      if (row.admitted) {
        const admittedTs = posts.filter(item => item.answer === 'ok').map(item => item.ts)
        expect(admittedTs).toHaveLength(1)
        await waitForCount(received, 1)
        expect(received).toHaveLength(1)
        const body = received[0]!.body
        expect(received[0]!.path).toBe('/internal/slack/handoff')
        expect(body.kind).toBe(row.admitted.kind)
        expect(body.content).toBe(row.admitted.content)
        expect(attachmentCount(body)).toBe(row.admitted.attachments)
        expect(body.providerMessageTs).toBe(admittedTs[0])
        expect(body.providerChannelId).toBe(row.channel)
        expect(body.threadTs).toBe(row.admitted.threadTs ?? null)
        expect('slackEventType' in body).toBe(false)
        return
      }

      expect(posts.every(item => item.answer === 'ignored')).toBe(true)
      const liveness = livenessPost(row.replyOnlyWhenMentioned, row.channel)
      expect(await postSlack(server, liveness.envelope)).toEqual({ status: 200, body: { ok: true } })
      await waitForCount(received, 1)
      expect(received).toHaveLength(1)
      expect(received[0]!.body.providerMessageTs).toBe(liveness.ts)
      expect(received[0]!.body.content).toBe(liveness.content)
      expect('slackEventType' in received[0]!.body).toBe(false)
      const refusedTs = new Set(posts.map(item => item.ts))
      expect(received.some(item => refusedTs.has(String(item.body.providerMessageTs)))).toBe(false)
    })
  })
})

it('the handoff body for a file message with a stripped mention equals the contract vector', async () => {
  const vectors = JSON.parse(
    readFileSync(
      new URL('../../tests/contracts/slack-message-handoff-vectors.json', import.meta.url),
      'utf8'
    )
  ) as Record<string, Record<string, unknown>>
  expect(Object.keys(vectors).sort()).toEqual(['messageWithFilesStrippedMention', 'plainMessage'])
  const fileVector = vectors.messageWithFilesStrippedMention!
  const plainVector = vectors.plainMessage!
  expect('slackEventType' in fileVector).toBe(false)
  expect('slackEventType' in plainVector).toBe(false)

  await withServer(M1, async ({ server, received }) => {
    const fileEnvelope = slackEnvelope({
      shape: 'file_share',
      channel: 'C123',
      text: `<@${BOT}>`,
      ids: {
        eventId: 'Ev0VECTOR0001',
        ts: '1710009000.000002',
        clientMsgId: '00000000-0000-4000-8000-0000000000a2',
      },
      files: twoFiles(),
    })
    expect(await postSlack(server, fileEnvelope)).toEqual({ status: 200, body: { ok: true } })
    await waitForCount(received, 1)

    const plainEnvelope = slackEnvelope({
      shape: 'message',
      channel: 'C123',
      text: `<@${BOT}> hello`,
      ids: {
        eventId: 'Ev0VECTOR0002',
        ts: '1710009000.000001',
        clientMsgId: '00000000-0000-4000-8000-0000000000a1',
      },
    })
    expect(await postSlack(server, plainEnvelope)).toEqual({ status: 200, body: { ok: true } })
    await waitForCount(received, 2)

    expect(received).toHaveLength(2)
    const fileBody = received.find(item => item.body.providerMessageTs === '1710009000.000002')!.body
    const plainBody = received.find(item => item.body.providerMessageTs === '1710009000.000001')!.body
    expect(fileBody).toEqual(fileVector)
    expect(plainBody).toEqual(plainVector)
    expect(fileBody.slackEventKind).toBe('event_callback')
    expect(fileBody.content).toBe('')
    expect(fileBody.attachments).toHaveLength(2)
    expect('slackEventType' in fileBody).toBe(false)
    expect('slackEventType' in plainBody).toBe(false)
  })
})

it('an edited app_mention is admitted in a mention-gated channel', async () => {
  // Shape of an observed edit that added a mention: an app_mention that carries
  // `edited`, with the original post's ts and client_msg_id.
  const ids = nextIds()
  const edited = slackEnvelope({
    shape: 'app_mention',
    channel: 'C123',
    // A user mention first and the bot mention later, so the bot-id strip and the
    // leading-mention strip give different content.
    text: `<@U0OTHER> please <@${BOT}> summarize`,
    ids,
    edited: true,
  })
  const editedEvent = edited.event as Record<string, unknown>
  const { edited: _removed, ...eventWithoutEdited } = editedEvent
  const notEdited = { ...edited, event_id: nextIds().eventId, event: eventWithoutEdited }
  const mentionOnlyIds = nextIds()
  const mentionOnly = slackEnvelope({
    shape: 'app_mention',
    channel: 'C123',
    text: `<@${BOT}>`,
    ids: mentionOnlyIds,
    edited: true,
  })

  await withServer(M1, async ({ server, received }) => {
    setTargetMode(M0)
    expect(await postSlack(server, edited)).toEqual({
      status: 200,
      body: { ok: true, ignored: true },
    })

    setTargetMode(M1)
    expect(await postSlack(server, notEdited)).toEqual({
      status: 200,
      body: { ok: true, ignored: true },
    })
    expect(await postSlack(server, mentionOnly)).toEqual({
      status: 200,
      body: { ok: true, ignored: true },
    })
    expect(await postSlack(server, edited)).toEqual({ status: 200, body: { ok: true } })

    await waitForCount(received, 1)
    expect(received).toHaveLength(1)
    const body = received[0]!.body
    expect(body.content).toBe('<@U0OTHER> please summarize')
    expect(body).toMatchObject({
      kind: 'slack.message',
      content: '<@U0OTHER> please summarize',
      providerChannelId: 'C123',
      providerMessageTs: ids.ts,
      providerEventId: `slack:T123:C123:${ids.clientMsgId}`,
      slackEventKind: 'event_callback',
    })
    expect('slackEventType' in body).toBe(false)
    expect(received.some(item => item.body.providerMessageTs === mentionOnlyIds.ts)).toBe(false)
  })
})

it('an authorization of another team does not decide the mention gate', async () => {
  const cases = {
    foreignLeading: post('ok', {
      shape: 'message',
      channel: 'C123',
      text: `<@${BOT}> hola`,
      authorizations: [AUTH_FOREIGN_TEAM],
    }),
    foreignTrailing: post('ignored', {
      shape: 'message',
      channel: 'C123',
      text: `hola <@${BOT}>`,
      authorizations: [AUTH_FOREIGN_TEAM],
    }),
    targetTrailing: post('ok', {
      shape: 'message',
      channel: 'C123',
      text: `hola <@${BOT}>`,
      authorizations: [AUTH_BOT],
    }),
    foreignOtherLeading: post('ok', {
      shape: 'message',
      channel: 'C123',
      text: '<@UOTHER> hola',
      authorizations: [AUTH_FOREIGN_TEAM],
    }),
    foreignOtherVerify: post('ok', {
      shape: 'message',
      channel: 'C123',
      text: '<@UOTHER> verify 123456',
      authorizations: [AUTH_FOREIGN_TEAM],
    }),
    notBotLeading: post('ok', {
      shape: 'message',
      channel: 'C123',
      text: `<@${BOT}> hola`,
      authorizations: [AUTH_NOT_BOT],
    }),
    notBotTrailing: post('ignored', {
      shape: 'message',
      channel: 'C123',
      text: `hola <@${BOT}>`,
      authorizations: [AUTH_NOT_BOT],
    }),
  }

  await withServer(M1, async ({ server, received }) => {
    for (const item of Object.values(cases)) {
      expect(await postSlack(server, item.envelope)).toEqual({
        status: 200,
        body: item.answer === 'ok' ? { ok: true } : { ok: true, ignored: true },
      })
    }

    await waitForCount(received, 5)
    expect(received).toHaveLength(5)
    const byTs = (ts: string) => received.filter(item => item.body.providerMessageTs === ts)

    // The leading cases arrived on the same server and target as the refused ones.
    expect(byTs(cases.foreignLeading.ts)).toHaveLength(1)
    expect(byTs(cases.foreignLeading.ts)[0]!.body).toMatchObject({
      kind: 'slack.message',
      content: 'hola',
    })
    expect(byTs(cases.targetTrailing.ts)[0]!.body).toMatchObject({
      kind: 'slack.message',
      content: 'hola',
    })
    expect(byTs(cases.foreignOtherLeading.ts)[0]!.body).toMatchObject({
      kind: 'slack.message',
      content: 'hola',
    })
    expect(byTs(cases.foreignOtherVerify.ts)[0]!.body).toMatchObject({
      kind: 'slack.enrollment',
      nonce: '123456',
    })
    expect(byTs(cases.notBotLeading.ts)[0]!.body).toMatchObject({
      kind: 'slack.message',
      content: 'hola',
    })
    expect(byTs(cases.foreignTrailing.ts)).toHaveLength(0)
    expect(byTs(cases.notBotTrailing.ts)).toHaveLength(0)
    for (const item of received) expect('slackEventType' in item.body).toBe(false)
  })
})

it('thread_broadcast is admitted like a message', async () => {
  const threadTs = '1710004000.000001'
  type Expected = {
    item: Post
    channel: string
    kind: 'slack.message' | 'slack.attachment-message.v1'
    content: string
    attachments: number
  }

  await withServer(M0, async ({ server, received }) => {
    const cases: Expected[] = []
    for (const channel of ['C123', 'D123']) {
      cases.push({
        item: post('ok', { shape: 'thread_broadcast', channel, text: 'hello channel', threadTs }),
        channel,
        kind: 'slack.message',
        content: 'hello channel',
        attachments: 0,
      })
      cases.push({
        item: post('ok', {
          shape: 'thread_broadcast',
          channel,
          text: 'with files',
          threadTs,
          files: twoFiles(),
        }),
        channel,
        kind: 'slack.attachment-message.v1',
        content: 'with files',
        attachments: 2,
      })
    }
    for (const { item } of cases) {
      expect(await postSlack(server, item.envelope)).toEqual({ status: 200, body: { ok: true } })
    }

    await waitForCount(received, cases.length)
    expect(received).toHaveLength(cases.length)
    for (const expected of cases) {
      const matches = received.filter(item => item.body.providerMessageTs === expected.item.ts)
      expect(matches).toHaveLength(1)
      const body = matches[0]!.body
      expect(body.kind).toBe(expected.kind)
      expect(body.content).toBe(expected.content)
      expect(attachmentCount(body)).toBe(expected.attachments)
      expect(body.providerChannelId).toBe(expected.channel)
      expect(body.threadTs).toBe(threadTs)
      expect('slackEventType' in body).toBe(false)
    }
  })

  await withServer(M1, async ({ server, received }) => {
    const mentionIds = nextIds()
    // Slack delivers the same reply a second time as an app_mention with its own event id.
    const appMentionCopy = post(
      'ignored',
      {
        shape: 'app_mention_thread_broadcast',
        channel: 'C123',
        text: `<@${BOT}> hello channel`,
        threadTs,
      },
      { ...mentionIds, eventId: nextIds().eventId }
    )
    const withoutMention = post('ignored', {
      shape: 'thread_broadcast',
      channel: 'C123',
      text: 'hello channel',
      threadTs,
    })
    const withMention = post(
      'ok',
      { shape: 'thread_broadcast', channel: 'C123', text: `<@${BOT}> hello channel`, threadTs },
      mentionIds
    )
    for (const item of [appMentionCopy, withoutMention, withMention]) {
      expect(await postSlack(server, item.envelope)).toEqual({
        status: 200,
        body: item.answer === 'ok' ? { ok: true } : { ok: true, ignored: true },
      })
    }

    // The mentioned reply arrived on the same server that refused the other two.
    await waitForCount(received, 1)
    expect(received).toHaveLength(1)
    expect(received[0]!.body).toMatchObject({
      kind: 'slack.message',
      content: 'hello channel',
      providerChannelId: 'C123',
      providerMessageTs: mentionIds.ts,
      threadTs,
    })
    expect('slackEventType' in received[0]!.body).toBe(false)
    expect(received.some(item => item.body.providerMessageTs === withoutMention.ts)).toBe(false)
  })
})

it('enrollment verdicts are unchanged', async () => {
  await withServer(M1, async ({ server, received }) => {
    const admitted = [
      { item: post('ok', { shape: 'message', channel: 'D123', text: 'verify 111111' }), nonce: '111111' },
      {
        item: post('ok', { shape: 'message', channel: 'C123', text: `<@${BOT}> verify 222222` }),
        nonce: '222222',
      },
      {
        item: post('ok', { shape: 'app_mention', channel: 'C123', text: `<@${BOT}> verify 333333` }),
        nonce: '333333',
      },
      {
        item: post('ok', { shape: 'file_share', channel: 'D123', text: 'verify 444444' }),
        nonce: '444444',
      },
    ]
    const threadBroadcast = post('ignored', {
      shape: 'thread_broadcast',
      channel: 'C123',
      text: `<@${BOT}> verify 555555`,
    })

    for (const { item } of admitted) {
      expect(await postSlack(server, item.envelope)).toEqual({ status: 200, body: { ok: true } })
    }
    expect(await postSlack(server, threadBroadcast.envelope)).toEqual({
      status: 200,
      body: { ok: true, ignored: true },
    })

    await waitForCount(received, admitted.length)
    expect(received).toHaveLength(admitted.length)
    for (const { item, nonce } of admitted) {
      const matches = received.filter(entry => entry.body.providerMessageTs === item.ts)
      expect(matches).toHaveLength(1)
      expect(matches[0]!.body).toMatchObject({ kind: 'slack.enrollment', nonce })
    }
    // The plain DM verify above was enrolled on this server; the reply also sent to the
    // channel gives neither an enrollment nor a message.
    expect(received.some(entry => entry.body.providerMessageTs === threadBroadcast.ts)).toBe(false)
    expect(received.some(entry => entry.body.nonce === '555555')).toBe(false)
  })
})
