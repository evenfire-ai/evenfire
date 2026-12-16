import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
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
// Bot A, the target's bot; bot B, another bot in the same workspace; a person.
const BOT = 'U0BOTA00001'
const BOT_B = 'U0BOTB00002'
const PERSON = 'U0PERSON001'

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
  attachments?: Array<Record<string, unknown>>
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
      // Not observed: a share of another message carries it in `attachments`.
      return input.attachments ? { ...message, attachments: input.attachments } : message
    case 'thread_reply':
      return {
        ...message,
        parent_user_id: 'U123',
        thread_ts: input.threadTs ?? '1710004000.000001',
      }
    case 'file_share':
      return {
        ...base,
        channel_type: channelType,
        display_as_bot: false,
        files: input.files ?? twoFiles(),
        subtype: 'file_share',
        type: 'message',
        upload: false,
        // Not observed: files posted as a thread reply.
        ...(input.threadTs ? { parent_user_id: 'U123', thread_ts: input.threadTs } : {}),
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
  attachments?: Array<Record<string, unknown>>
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

type ThreadState = 'none' | 'sole' | 'shared'
// The stored `replyOnlyWhenMentioned`: control-api still answers it for one release (X17);
// the reader does not read it (R41).
type StoredOption = true | false | 'unset'

/**
 * The stubbed control-api answer, as the real client returns it: the bot user id only
 * for a request with `botIdentity: 'required'`, the thread state only for a request that
 * sent `opensThread`, and the stored option as control-api still sends it.
 */
function setTarget(threadState: ThreadState, option: StoredOption = false): void {
  verifySlackTargetSignature.mockImplementation(
    async (_cfg: unknown, params: { botIdentity: string; opensThread?: boolean }) => ({
      ok: true,
      hostRef: 'test-host',
      communicationChannelRef: 'channels/slack-cc',
      providerWorkspaceId: 'T123',
      replyInThreads: false,
      ...(option === 'unset' ? {} : { replyOnlyWhenMentioned: option }),
      channelName: 'slack-cc',
      channelNamespace: 'channels',
      botUserId: params.botIdentity === 'required' ? BOT : null,
      threadState: params.opensThread === undefined ? null : threadState,
    })
  )
}

type VerifyCall = { botIdentity: string; opensThread?: boolean }

/** The `botIdentity` and `opensThread` of every verify request since the server started. */
function verifyCalls(): VerifyCall[] {
  return verifySlackTargetSignature.mock.calls.map(call => {
    const params = call[1] as VerifyCall
    return {
      botIdentity: params.botIdentity,
      ...('opensThread' in params ? { opensThread: params.opensThread } : {}),
    }
  })
}

async function withServer(
  target: { threadState: ThreadState; option?: StoredOption },
  run: (ctx: { server: http.Server; received: CapturedHandoff[] }) => Promise<void>
): Promise<void> {
  setTarget(target.threadState, target.option ?? false)
  verifySlackTargetSignature.mockClear()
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

// `verify`: the verify request the post must produce. `true` / `false` is a request with
// `botIdentity: 'required'` and that `opensThread`; `not_required` is one without either.
type Post = {
  envelope: Record<string, unknown>
  answer: 'ok' | 'ignored'
  ts: string
  verify: boolean | 'not_required'
}

function expectedVerifyCall(item: Pick<Post, 'verify'>): VerifyCall {
  return item.verify === 'not_required'
    ? { botIdentity: 'not_required' }
    : { botIdentity: 'required', opensThread: item.verify }
}

type Admitted = {
  kind: 'slack.message' | 'slack.attachment-message.v1'
  content: string
  attachments: number
  threadTs?: string
}

type AdmissionRow = {
  row: string
  title: string
  threadState: ThreadState
  channel: string
  posts: () => Post[]
  admitted: null | Admitted
}

function post(
  answer: Post['answer'],
  input: Omit<Parameters<typeof slackEnvelope>[0], 'ids'>,
  options: { ids?: Ids; verify?: Post['verify'] } = {}
): Post {
  const ids = options.ids ?? nextIds()
  return {
    envelope: slackEnvelope({ ...input, ids }),
    answer,
    ts: ids.ts,
    verify: options.verify ?? true,
  }
}

// The message the target admits on the same server, posted after every refused envelope:
// a plain message in a one-to-one DM, a top-level message that starts with the bot's
// mention elsewhere. Neither is admitted by the thread state.
function livenessPost(channel: string): Post & { content: string } {
  const text = channel.startsWith('D') ? 'liveness check' : `<@${BOT}> liveness check`
  return { ...post('ok', { shape: 'message', channel, text }), content: 'liveness check' }
}

/**
 * Posts every envelope and checks the answers, the verify requests and the hand-offs:
 * one hand-off per admitted copy with one provider event id, or, when nothing is admitted,
 * a liveness post handed off on the same server and nothing else.
 */
async function runPosts(
  server: http.Server,
  received: CapturedHandoff[],
  channel: string,
  posts: Post[],
  admitted: null | Admitted
): Promise<void> {
  for (const item of posts) {
    expect(await postSlack(server, item.envelope)).toEqual({
      status: 200,
      body: item.answer === 'ok' ? { ok: true } : { ok: true, ignored: true },
    })
  }

  if (admitted) {
    expect(verifyCalls()).toEqual(posts.map(expectedVerifyCall))
    const admittedTs = posts.filter(item => item.answer === 'ok').map(item => item.ts)
    expect(new Set(admittedTs).size).toBe(1)
    await waitForCount(received, admittedTs.length)
    expect(received).toHaveLength(admittedTs.length)
    expect(new Set(received.map(item => item.body.providerEventId)).size).toBe(1)
    for (const handoff of received) {
      const body = handoff.body
      expect(handoff.path).toBe('/internal/slack/handoff')
      expect(body.kind).toBe(admitted.kind)
      expect(body.content).toBe(admitted.content)
      expect(attachmentCount(body)).toBe(admitted.attachments)
      expect(body.providerMessageTs).toBe(admittedTs[0])
      expect(body.providerChannelId).toBe(channel)
      expect(body.threadTs).toBe(admitted.threadTs ?? null)
      expect('providerMessageEditTs' in body).toBe(false)
      expect('slackEventType' in body).toBe(false)
    }
    return
  }

  expect(posts.every(item => item.answer === 'ignored')).toBe(true)
  const liveness = livenessPost(channel)
  expect(await postSlack(server, liveness.envelope)).toEqual({ status: 200, body: { ok: true } })
  // Witness: every refused post reached the verify request it had to make.
  expect(verifyCalls()).toEqual([...posts, liveness].map(expectedVerifyCall))
  await waitForCount(received, 1)
  expect(received).toHaveLength(1)
  expect(received[0]!.body.providerMessageTs).toBe(liveness.ts)
  expect(received[0]!.body.content).toBe(liveness.content)
  expect('slackEventType' in received[0]!.body).toBe(false)
  const refusedTs = new Set(posts.map(item => item.ts))
  expect(received.some(item => refusedTs.has(String(item.body.providerMessageTs)))).toBe(false)
}

/** Two copies of one post: the `message` copy and the `app_mention` copy (same ts and id). */
function bothCopies(
  answer: Post['answer'],
  input: { channel: string; text: string; threadTs?: string },
  verify: Post['verify'] = true
): Post[] {
  const message = nextIds()
  const appMention = { ...nextIds(), ts: message.ts, clientMsgId: message.clientMsgId }
  return [
    post(answer, { shape: 'message', ...input }, { ids: message, verify }),
    post(answer, { shape: 'app_mention', ...input }, { ids: appMention, verify }),
  ]
}

const THREAD = '1710004000.000001'

// A share of another post: its text, and the mention in it, are in `attachments` only.
function share(text: string, from: { user?: string; botId?: string }): Record<string, unknown> {
  return {
    is_share: true,
    is_msg_unfurl: true,
    text,
    ts: '1710003000.000001',
    channel_id: 'C123',
    ...(from.user ? { author_id: from.user } : {}),
    ...(from.botId ? { bot_id: from.botId } : {}),
  }
}

// S1 (C6): one case per C3 row R1-R18. Every case runs with the stored option `false`,
// the value under which the base answered every message, so a reader that reads the
// option again admits the refused cases. A top-level case that must be refused runs with
// the state `sole`: a top-level event is never admitted by its thread state (SF-10).
const ADMISSION_ROWS: AdmissionRow[] = [
  {
    row: 'R1',
    title: 'one-to-one DM, message without a mention: handed off, text kept',
    threadState: 'none',
    channel: 'D123',
    posts: () => [post('ok', { shape: 'message', channel: 'D123', text: 'hello' })],
    admitted: { kind: 'slack.message', content: 'hello', attachments: 0 },
  },
  {
    row: 'R1',
    title: 'one-to-one DM, message that mentions the bot: handed off, mention kept',
    threadState: 'none',
    channel: 'D123',
    posts: () => [post('ok', { shape: 'message', channel: 'D123', text: `<@${BOT}> hello` })],
    admitted: { kind: 'slack.message', content: `<@${BOT}> hello`, attachments: 0 },
  },
  {
    row: 'R1',
    title: 'one-to-one DM thread, state none: handed off, thread kept',
    threadState: 'none',
    channel: 'D123',
    posts: () => [
      post('ok', { shape: 'thread_reply', channel: 'D123', text: 'hello', threadTs: THREAD }),
    ],
    admitted: { kind: 'slack.message', content: 'hello', attachments: 0, threadTs: THREAD },
  },
  {
    row: 'R1',
    title: 'one-to-one DM, file_share: attachment hand-off, text kept',
    threadState: 'none',
    channel: 'D123',
    posts: () => [post('ok', { shape: 'file_share', channel: 'D123', text: 'see files' })],
    admitted: { kind: 'slack.attachment-message.v1', content: 'see files', attachments: 2 },
  },
  {
    row: 'R2',
    title: 'group DM, top level, no mention, state sole: refused',
    threadState: 'sole',
    channel: 'G123',
    posts: () => [post('ignored', { shape: 'message', channel: 'G123', text: 'hello' })],
    admitted: null,
  },
  {
    row: 'R2',
    title: 'group DM, thread the bot follows alone, no mention: handed off',
    threadState: 'sole',
    channel: 'G123',
    posts: () => [
      post('ok', { shape: 'thread_reply', channel: 'G123', text: 'hello', threadTs: THREAD }),
    ],
    admitted: { kind: 'slack.message', content: 'hello', attachments: 0, threadTs: THREAD },
  },
  {
    row: 'R3',
    title: 'channel, top level, no mention, state sole: refused',
    threadState: 'sole',
    channel: 'C123',
    posts: () => [post('ignored', { shape: 'message', channel: 'C123', text: 'hello world' })],
    admitted: null,
  },
  {
    row: 'R3',
    title: 'channel, top level, @here and @channel, state sole: refused',
    threadState: 'sole',
    channel: 'C123',
    posts: () => [
      post('ignored', { shape: 'message', channel: 'C123', text: '<!here> hello' }),
      post('ignored', { shape: 'message', channel: 'C123', text: '<!channel> hello' }),
    ],
    admitted: null,
  },
  {
    row: 'R3',
    title: "channel, top level, a person's mention, state sole: refused",
    threadState: 'sole',
    channel: 'C123',
    posts: () => [post('ignored', { shape: 'message', channel: 'C123', text: `<@${PERSON}> hi` })],
    admitted: null,
  },
  {
    row: 'R3',
    title: "channel, top level, the bot's name as plain text, state sole: refused",
    threadState: 'sole',
    channel: 'C123',
    posts: () => [post('ignored', { shape: 'message', channel: 'C123', text: 'evenfire, hi' })],
    admitted: null,
  },
  {
    row: 'R3',
    title: 'channel, top level, file_share without a mention, state sole: refused',
    threadState: 'sole',
    channel: 'C123',
    posts: () => [post('ignored', { shape: 'file_share', channel: 'C123', text: 'see files' })],
    admitted: null,
  },
  {
    row: 'R4',
    title: 'channel, leading bot mention: handed off, mention stripped',
    threadState: 'none',
    channel: 'C123',
    posts: () => [post('ok', { shape: 'message', channel: 'C123', text: `<@${BOT}> hola` })],
    admitted: { kind: 'slack.message', content: 'hola', attachments: 0 },
  },
  {
    row: 'R4',
    title: 'channel, leading bot mention with a label: handed off, mention stripped',
    threadState: 'none',
    channel: 'C123',
    posts: () => [
      post('ok', { shape: 'message', channel: 'C123', text: `<@${BOT}|evenfire> hola` }),
    ],
    admitted: { kind: 'slack.message', content: 'hola', attachments: 0 },
  },
  {
    row: 'R4',
    title: 'private channel, leading bot mention: handed off, mention stripped',
    threadState: 'none',
    channel: 'G123',
    posts: () => [post('ok', { shape: 'message', channel: 'G123', text: `<@${BOT}> hola` })],
    admitted: { kind: 'slack.message', content: 'hola', attachments: 0 },
  },
  {
    row: 'R4',
    title: 'channel, app_mention copy with a leading mention: handed off, mention stripped',
    threadState: 'none',
    channel: 'C123',
    posts: () => [post('ok', { shape: 'app_mention', channel: 'C123', text: `<@${BOT}> hola` })],
    admitted: { kind: 'slack.message', content: 'hola', attachments: 0 },
  },
  {
    row: 'R5',
    title:
      'channel, mention in the middle: the message and app_mention copies are handed off with one provider event id',
    threadState: 'none',
    channel: 'C123',
    posts: () => bothCopies('ok', { channel: 'C123', text: `hola <@${BOT}> summarize` }),
    admitted: { kind: 'slack.message', content: `hola <@${BOT}> summarize`, attachments: 0 },
  },
  {
    row: 'R5',
    title: 'private channel, mention followed by punctuation: the message copy alone is handed off',
    threadState: 'none',
    channel: 'G123',
    posts: () => [
      post('ok', { shape: 'message', channel: 'G123', text: `hola <@${BOT}>, please` }),
    ],
    admitted: { kind: 'slack.message', content: `hola <@${BOT}>, please`, attachments: 0 },
  },
  {
    row: 'R5',
    title: 'channel, leading mention: both copies handed off with one provider event id',
    threadState: 'none',
    channel: 'C123',
    posts: () => bothCopies('ok', { channel: 'C123', text: `<@${BOT}> hola` }),
    admitted: { kind: 'slack.message', content: 'hola', attachments: 0 },
  },
  {
    row: 'R6',
    title: 'channel, top level, mention of bot B only, state sole: refused',
    threadState: 'sole',
    channel: 'C123',
    posts: () => [post('ignored', { shape: 'message', channel: 'C123', text: `<@${BOT_B}> hola` })],
    admitted: null,
  },
  {
    row: 'R7',
    title: 'channel, mention of bots A and B: handed off, only the leading mention stripped',
    threadState: 'none',
    channel: 'C123',
    posts: () => [
      post('ok', { shape: 'message', channel: 'C123', text: `<@${BOT}> <@${BOT_B}> hola` }),
    ],
    admitted: { kind: 'slack.message', content: `<@${BOT_B}> hola`, attachments: 0 },
  },
  {
    row: 'R8',
    title: "channel, the bot's mention only inside a shared message, state sole: refused",
    threadState: 'sole',
    channel: 'C123',
    posts: () => [
      post('ignored', {
        shape: 'message',
        channel: 'C123',
        text: 'look at this',
        attachments: [share(`<@${BOT}> hola`, { user: PERSON })],
      }),
    ],
    admitted: null,
  },
  {
    row: 'R9',
    title: "channel, a share of the bot's answer outside its thread, state sole: refused",
    threadState: 'sole',
    channel: 'C123',
    posts: () => [
      post('ignored', {
        shape: 'message',
        channel: 'C123',
        text: 'see the answer',
        attachments: [share('the answer', { botId: 'B0BOTA00001' })],
      }),
    ],
    admitted: null,
  },
  {
    row: 'R10',
    title: 'channel, mention with files and no text: attachment hand-off, empty content',
    threadState: 'none',
    channel: 'C123',
    posts: () => [post('ok', { shape: 'file_share', channel: 'C123', text: `<@${BOT}>` })],
    admitted: { kind: 'slack.attachment-message.v1', content: '', attachments: 2 },
  },
  {
    row: 'R10',
    title: 'channel, app_mention with files: attachment hand-off, mention stripped',
    threadState: 'none',
    channel: 'C123',
    posts: () => [
      post('ok', { shape: 'app_mention_files', channel: 'C123', text: `<@${BOT}> look` }),
    ],
    admitted: { kind: 'slack.attachment-message.v1', content: 'look', attachments: 2 },
  },
  {
    row: 'R11',
    title: 'channel, a post that is only the mention: both copies refused, opensThread false',
    threadState: 'sole',
    channel: 'C123',
    posts: () => bothCopies('ignored', { channel: 'C123', text: `<@${BOT}>` }, false),
    admitted: null,
  },
  {
    row: 'R12',
    title: 'channel, reply in a thread the bot was never addressed in (none): refused',
    threadState: 'none',
    channel: 'C123',
    posts: () => [
      post('ignored', { shape: 'thread_reply', channel: 'C123', text: 'hello', threadTs: THREAD }),
    ],
    admitted: null,
  },
  {
    row: 'R13',
    title: 'channel, reply in a thread the bot follows alone (sole): handed off, thread kept',
    threadState: 'sole',
    channel: 'C123',
    posts: () => [
      post('ok', { shape: 'thread_reply', channel: 'C123', text: 'hello', threadTs: THREAD }),
    ],
    admitted: { kind: 'slack.message', content: 'hello', attachments: 0, threadTs: THREAD },
  },
  {
    row: 'R13',
    title: 'channel, reply also sent to the channel in a sole thread: handed off',
    threadState: 'sole',
    channel: 'C123',
    posts: () => [
      post('ok', { shape: 'thread_broadcast', channel: 'C123', text: 'hello', threadTs: THREAD }),
    ],
    admitted: { kind: 'slack.message', content: 'hello', attachments: 0, threadTs: THREAD },
  },
  {
    row: 'R14',
    title: 'channel, sole thread, reply with @here: handed off, text kept',
    threadState: 'sole',
    channel: 'C123',
    posts: () => [
      post('ok', {
        shape: 'thread_reply',
        channel: 'C123',
        text: '<!here> hello',
        threadTs: THREAD,
      }),
    ],
    admitted: { kind: 'slack.message', content: '<!here> hello', attachments: 0, threadTs: THREAD },
  },
  {
    row: 'R14',
    title: "channel, sole thread, reply with a person's mention: handed off, text kept",
    threadState: 'sole',
    channel: 'C123',
    posts: () => [
      post('ok', {
        shape: 'thread_reply',
        channel: 'C123',
        text: `<@${PERSON}> can you check`,
        threadTs: THREAD,
      }),
    ],
    admitted: {
      kind: 'slack.message',
      content: `<@${PERSON}> can you check`,
      attachments: 0,
      threadTs: THREAD,
    },
  },
  {
    row: 'R15',
    title: 'channel, reply that names bot B only, answered shared: refused',
    threadState: 'shared',
    channel: 'C123',
    posts: () => [
      post('ignored', {
        shape: 'thread_reply',
        channel: 'C123',
        text: `<@${BOT_B}> hola`,
        threadTs: THREAD,
      }),
    ],
    admitted: null,
  },
  {
    row: 'R16',
    title: 'channel, sole thread, only a file: attachment hand-off, thread kept',
    threadState: 'sole',
    channel: 'C123',
    posts: () => [post('ok', { shape: 'file_share', channel: 'C123', text: '', threadTs: THREAD })],
    admitted: {
      kind: 'slack.attachment-message.v1',
      content: '',
      attachments: 2,
      threadTs: THREAD,
    },
  },
  {
    row: 'R17',
    title: 'channel, reply in a shared thread without a mention: refused',
    threadState: 'shared',
    channel: 'C123',
    posts: () => [
      post('ignored', { shape: 'thread_reply', channel: 'C123', text: 'hello', threadTs: THREAD }),
    ],
    admitted: null,
  },
  {
    row: 'R18',
    title: "channel, the bot's mention in a shared thread: handed off, mention stripped",
    threadState: 'shared',
    channel: 'C123',
    posts: () => [
      post('ok', {
        shape: 'thread_reply',
        channel: 'C123',
        text: `<@${BOT}> hola`,
        threadTs: THREAD,
      }),
    ],
    admitted: { kind: 'slack.message', content: 'hola', attachments: 0, threadTs: THREAD },
  },
  // Subtypes the reader never admits, as at the base: no message identity, so the bot id
  // and the thread state are not asked for.
  {
    row: 'base',
    title: 'channel, channel_join with the bot mention: refused without the bot id',
    threadState: 'sole',
    channel: 'C123',
    posts: () => [
      post(
        'ignored',
        { shape: 'channel_join', channel: 'C123', text: `<@${BOT}> joined` },
        { verify: 'not_required' }
      ),
    ],
    admitted: null,
  },
  {
    row: 'base',
    title: 'channel, me_message with the bot mention: refused without the bot id',
    threadState: 'sole',
    channel: 'C123',
    posts: () => [
      post(
        'ignored',
        { shape: 'me_message', channel: 'C123', text: `<@${BOT}> waves` },
        { verify: 'not_required' }
      ),
    ],
    admitted: null,
  },
  {
    // pr01-slack-accept-mark R6 (X5): the reader hands the retry off too.
    row: 'base',
    title: 'channel, retry of the same envelope: handed off again with one provider event id',
    threadState: 'none',
    channel: 'C123',
    posts: () => {
      const first = post('ok', { shape: 'message', channel: 'C123', text: `<@${BOT}> hola` })
      return [first, { ...first }]
    },
    admitted: { kind: 'slack.message', content: 'hola', attachments: 0 },
  },
]

describe('S1 admission table: C3 rows R1-R18', () => {
  it.each(ADMISSION_ROWS)('$row: $title', async row => {
    await withServer({ threadState: row.threadState }, async ({ server, received }) => {
      await runPosts(server, received, row.channel, row.posts(), row.admitted)
    })
  })
})

describe('S1 R41: the stored option is not read', () => {
  it.each([true, false, 'unset'] as const)(
    'stored option %s: unmentioned top-level refused, leading mention stripped, DM handed off',
    async option => {
      await withServer({ threadState: 'none', option }, async ({ server, received }) => {
        const refused = post('ignored', { shape: 'message', channel: 'C123', text: 'hello' })
        const mentioned = post('ok', { shape: 'message', channel: 'C123', text: `<@${BOT}> hola` })
        const direct = post('ok', { shape: 'message', channel: 'D123', text: 'hello' })
        for (const item of [refused, mentioned, direct]) {
          expect(await postSlack(server, item.envelope)).toEqual({
            status: 200,
            body: item.answer === 'ok' ? { ok: true } : { ok: true, ignored: true },
          })
        }
        expect(verifyCalls()).toEqual([refused, mentioned, direct].map(expectedVerifyCall))
        await waitForCount(received, 2)
        expect(received).toHaveLength(2)
        const byTs = (ts: string) => received.find(item => item.body.providerMessageTs === ts)
        expect(byTs(mentioned.ts)!.body.content).toBe('hola')
        expect(byTs(direct.ts)!.body.content).toBe('hello')
        expect(byTs(refused.ts)).toBeUndefined()
        // The option is not carried to channel-reader either.
        for (const item of received) {
          expect(JSON.stringify(item.body)).not.toContain('replyOnlyWhenMentioned')
        }
      })
    }
  )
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

  await withServer({ threadState: 'none' }, async ({ server, received }) => {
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
    const fileBody = received.find(
      item => item.body.providerMessageTs === '1710009000.000002'
    )!.body
    const plainBody = received.find(
      item => item.body.providerMessageTs === '1710009000.000001'
    )!.body
    expect(fileBody).toEqual(fileVector)
    expect(plainBody).toEqual(plainVector)
    expect(fileBody.slackEventKind).toBe('event_callback')
    expect(fileBody.content).toBe('')
    expect(fileBody.attachments).toHaveLength(2)
    expect('slackEventType' in fileBody).toBe(false)
    expect('slackEventType' in plainBody).toBe(false)
  })
})

it('thread_broadcast is admitted like a message', async () => {
  // A reply also sent to the channel is in a thread (SP-3): in a one-to-one DM it is
  // admitted, in a channel when the bot follows the thread alone.
  await withServer({ threadState: 'sole' }, async ({ server, received }) => {
    const cases: Array<{
      item: Post
      channel: string
      kind: Admitted['kind']
      content: string
      attachments: number
    }> = []
    for (const channel of ['C123', 'D123']) {
      cases.push({
        item: post('ok', {
          shape: 'thread_broadcast',
          channel,
          text: 'hello channel',
          threadTs: THREAD,
        }),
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
          threadTs: THREAD,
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
    expect(verifyCalls()).toEqual(cases.map(({ item }) => expectedVerifyCall(item)))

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
      expect(body.threadTs).toBe(THREAD)
      expect('slackEventType' in body).toBe(false)
    }
  })

  await withServer({ threadState: 'shared' }, async ({ server, received }) => {
    const mentionIds = nextIds()
    // Slack delivers the same reply a second time as an app_mention with its own event id
    // and the same client_msg_id: both copies are handed off with one provider event id,
    // and channel-reader's accept mark decides the second (pr01-slack-accept-mark R11, X5).
    const appMentionCopy = post(
      'ok',
      {
        shape: 'app_mention_thread_broadcast',
        channel: 'C123',
        text: `<@${BOT}> hello channel`,
        threadTs: THREAD,
      },
      { ids: { ...mentionIds, eventId: nextIds().eventId } }
    )
    const withoutMention = post('ignored', {
      shape: 'thread_broadcast',
      channel: 'C123',
      text: 'hello channel',
      threadTs: THREAD,
    })
    const withMention = post(
      'ok',
      {
        shape: 'thread_broadcast',
        channel: 'C123',
        text: `<@${BOT}> hello channel`,
        threadTs: THREAD,
      },
      { ids: mentionIds }
    )
    for (const item of [appMentionCopy, withoutMention, withMention]) {
      expect(await postSlack(server, item.envelope)).toEqual({
        status: 200,
        body: item.answer === 'ok' ? { ok: true } : { ok: true, ignored: true },
      })
    }
    expect(verifyCalls()).toEqual(
      [appMentionCopy, withoutMention, withMention].map(expectedVerifyCall)
    )

    // The mentioned reply arrived twice, with one provider event id, on the same server
    // that refused the reply without a mention in the shared thread.
    await waitForCount(received, 2)
    expect(received).toHaveLength(2)
    for (const handoff of received) {
      expect(handoff.body).toMatchObject({
        kind: 'slack.message',
        content: 'hello channel',
        providerChannelId: 'C123',
        providerMessageTs: mentionIds.ts,
        threadTs: THREAD,
      })
    }
    expect(received[1]!.body.providerEventId).toBe(received[0]!.body.providerEventId)
    expect('slackEventType' in received[0]!.body).toBe(false)
    expect(received.some(item => item.body.providerMessageTs === withoutMention.ts)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Edits (S6) and bot posts (S5).
// ---------------------------------------------------------------------------

type EditInput = {
  channel: string
  text: string
  previousText?: string | null
  threadTs?: string
  user?: string
  botId?: string
  edited?: boolean
  ids?: { eventId: string; ts: string; clientMsgId: string; editedTs: string }
}

function nextEditIds(): { eventId: string; ts: string; clientMsgId: string; editedTs: string } {
  const original = nextIds()
  const edit = nextIds()
  return {
    eventId: edit.eventId,
    ts: original.ts,
    clientMsgId: original.clientMsgId,
    editedTs: edit.ts,
  }
}

/**
 * A `message_changed` delivery as Slack documents it: the edited message, with its
 * original `ts`, `client_msg_id`, `edited` and, for a reply, `thread_ts`, is in
 * `event.message`; the outer event carries the conversation and the delivery's own `ts`,
 * and no text, user or thread of its own.
 */
function editEnvelope(input: EditInput): Record<string, unknown> {
  const ids = input.ids ?? nextEditIds()
  const channelType = input.channel.startsWith('D') ? 'im' : 'channel'
  const author = input.user ?? 'U123'
  const message = {
    blocks: richTextBlocks(input.text),
    client_msg_id: ids.clientMsgId,
    team: 'T123',
    text: input.text,
    ts: ids.ts,
    type: 'message',
    user: author,
    ...(input.botId ? { bot_id: input.botId } : {}),
    ...(input.edited === false ? {} : { edited: { user: author, ts: ids.editedTs } }),
    ...(input.threadTs ? { thread_ts: input.threadTs, parent_user_id: 'U123' } : {}),
  }
  const previous =
    input.previousText === null
      ? { ...message, text: undefined, blocks: undefined, edited: undefined }
      : { ...message, text: input.previousText ?? 'before the edit', edited: undefined }
  return {
    api_app_id: 'A0FIXTURE01',
    authorizations: [AUTH_BOT],
    context_enterprise_id: null,
    context_team_id: 'T123',
    event: {
      channel: input.channel,
      channel_type: channelType,
      event_ts: ids.editedTs,
      hidden: true,
      message,
      previous_message: JSON.parse(JSON.stringify(previous)) as Record<string, unknown>,
      subtype: 'message_changed',
      ts: ids.editedTs,
      type: 'message',
    },
    event_context: '4-fixture-event-context',
    event_id: ids.eventId,
    event_time: 1710005000,
    is_ext_shared_channel: false,
    team_id: 'T123',
    token: 'fixture-verification-token',
    type: 'event_callback',
  }
}

type EditCase = {
  row: string
  title: string
  threadState: ThreadState
  input: EditInput
  verify: Post['verify']
  admitted: null | { content: string; threadTs?: string }
}

const EDIT_CASES: EditCase[] = [
  {
    row: 'R27/R93',
    title:
      'top-level edit that keeps the mention, delivered only as message_changed: handed off with the edit identity',
    threadState: 'none',
    input: { channel: 'C123', text: `<@${BOT}> hola again`, previousText: `<@${BOT}> hola` },
    verify: true,
    admitted: { content: 'hola again' },
  },
  {
    row: 'R27',
    title: 'edit in a one-to-one DM without a mention: handed off with the edit identity',
    threadState: 'none',
    input: { channel: 'D123', text: 'hello again', previousText: 'hello' },
    verify: true,
    admitted: { content: 'hello again' },
  },
  {
    row: 'R27/R94',
    title: 'edit of a reply in a sole thread, no mention: thread read from event.message',
    threadState: 'sole',
    input: { channel: 'C123', text: 'hello again', previousText: 'hello', threadTs: THREAD },
    verify: true,
    admitted: { content: 'hello again', threadTs: THREAD },
  },
  {
    row: 'R29',
    title: 'top-level edit that removes the mention, state sole: refused after the gate ran',
    threadState: 'sole',
    input: { channel: 'C123', text: 'hola', previousText: `<@${BOT}> hola` },
    verify: true,
    admitted: null,
  },
  {
    row: 'R29',
    title: 'edit that removes the mention in a shared thread: refused after the gate ran',
    threadState: 'shared',
    input: { channel: 'C123', text: 'hola', previousText: `<@${BOT}> hola`, threadTs: THREAD },
    verify: true,
    admitted: null,
  },
  {
    row: 'R31',
    title:
      'update with an unchanged text that mentions the bot: refused before the bot id is asked',
    threadState: 'none',
    input: { channel: 'C123', text: `<@${BOT}> hola`, previousText: `<@${BOT}> hola` },
    verify: 'not_required',
    admitted: null,
  },
  {
    row: 'R31',
    title:
      'update without edited (a link preview) that mentions the bot: refused before the bot id is asked',
    threadState: 'none',
    input: { channel: 'C123', text: `<@${BOT}> hola`, previousText: `<@${BOT}> hi`, edited: false },
    verify: 'not_required',
    admitted: null,
  },
  {
    row: 'R92',
    title: "edit of a thread's first post that never mentions the bot, state sole: refused",
    threadState: 'sole',
    // The first post of a thread: its thread_ts equals its own ts.
    input: (() => {
      const ids = nextEditIds()
      return { channel: 'C123', text: 'root, edited', previousText: 'root', threadTs: ids.ts, ids }
    })(),
    verify: true,
    admitted: null,
  },
]

describe('S6 edit parse', () => {
  it.each(EDIT_CASES)('$row: $title', async edit => {
    await withServer({ threadState: edit.threadState }, async ({ server, received }) => {
      const ids = edit.input.ids ?? nextEditIds()
      const envelope = editEnvelope({ ...edit.input, ids })
      const item: Post = {
        envelope,
        answer: edit.admitted ? 'ok' : 'ignored',
        ts: ids.ts,
        verify: edit.verify,
      }
      if (edit.admitted) {
        expect(await postSlack(server, envelope)).toEqual({ status: 200, body: { ok: true } })
        expect(verifyCalls()).toEqual([expectedVerifyCall(item)])
        await waitForCount(received, 1)
        expect(received).toHaveLength(1)
        expect(received[0]!.body).toMatchObject({
          kind: 'slack.message',
          content: edit.admitted.content,
          providerChannelId: edit.input.channel,
          providerEventId: `slack:T123:${edit.input.channel}:${ids.ts}:edited:${ids.editedTs}`,
          providerMessageTs: ids.ts,
          providerMessageEditTs: ids.editedTs,
          threadTs: edit.admitted.threadTs ?? null,
        })
        return
      }
      await runPosts(server, received, edit.input.channel, [item], null)
    })
  })

  it('R28: an edit that adds the mention arrives as both copies, each with the edit identity', async () => {
    await withServer({ threadState: 'none' }, async ({ server, received }) => {
      const ids = nextEditIds()
      const changed = editEnvelope({
        channel: 'C123',
        text: `<@${BOT}> hola`,
        previousText: 'hola',
        ids,
      })
      // The app_mention copy of the same edit: the original ts and client_msg_id, and the
      // same `edited.ts` (SP-5).
      const appMention = slackEnvelope({
        shape: 'app_mention',
        channel: 'C123',
        text: `<@${BOT}> hola`,
        ids: { eventId: nextIds().eventId, ts: ids.ts, clientMsgId: ids.clientMsgId },
      })
      ;(appMention.event as Record<string, unknown>).edited = { user: 'U123', ts: ids.editedTs }
      expect(await postSlack(server, appMention)).toEqual({ status: 200, body: { ok: true } })
      expect(await postSlack(server, changed)).toEqual({ status: 200, body: { ok: true } })
      expect(verifyCalls()).toEqual([
        { botIdentity: 'required', opensThread: true },
        { botIdentity: 'required', opensThread: true },
      ])
      await waitForCount(received, 2)
      expect(received).toHaveLength(2)
      for (const handoff of received) {
        expect(handoff.body).toMatchObject({
          content: 'hola',
          providerEventId: `slack:T123:C123:${ids.ts}:edited:${ids.editedTs}`,
          providerMessageTs: ids.ts,
          providerMessageEditTs: ids.editedTs,
        })
      }
    })
  })

  it('R31: an edit without a readable previous text is logged and refused before the bot id is asked', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await withServer({ threadState: 'none' }, async ({ server, received }) => {
      const ids = nextEditIds()
      const envelope = editEnvelope({
        channel: 'C123',
        text: `<@${BOT}> hola`,
        previousText: null,
        ids,
      })
      await runPosts(
        server,
        received,
        'C123',
        [{ envelope, answer: 'ignored', ts: ids.ts, verify: 'not_required' }],
        null
      )
    })
    const lines = warn.mock.calls.map(call => String(call[0]))
    const malformed = lines.filter(line =>
      line.includes('slack edit without a readable text ignored')
    )
    expect(malformed).toHaveLength(1)
    // No field of the edit is logged.
    expect(malformed[0]).not.toContain('hola')
    expect(malformed[0]).not.toContain(BOT)
  })

  it('R34: a deleted message is refused before the bot id is asked', async () => {
    await withServer({ threadState: 'none' }, async ({ server, received }) => {
      const ids = nextIds()
      const envelope = {
        ...slackEnvelope({ shape: 'message', channel: 'C123', text: 'unused', ids }),
        event: {
          channel: 'C123',
          channel_type: 'channel',
          deleted_ts: '1710004000.000009',
          event_ts: ids.ts,
          hidden: true,
          previous_message: { type: 'message', text: `<@${BOT}> hola`, ts: '1710004000.000009' },
          subtype: 'message_deleted',
          ts: ids.ts,
          type: 'message',
        },
      }
      await runPosts(
        server,
        received,
        'C123',
        [{ envelope, answer: 'ignored', ts: ids.ts, verify: 'not_required' }],
        null
      )
    })
  })
})

describe('S5 bot posts and bot edits are never handed off', () => {
  const cases: Array<{
    title: string
    envelope: () => { envelope: Record<string, unknown>; ts: string }
  }> = [
    {
      title: "an app's post that mentions the bot",
      envelope: () => {
        const ids = nextIds()
        return {
          envelope: slackEnvelope({
            shape: 'bot_message',
            channel: 'C123',
            text: `<@${BOT}> hola`,
            ids,
          }),
          ts: ids.ts,
        }
      },
    },
    {
      title: "bot B's post that mentions bot A, in a thread",
      envelope: () => {
        const ids = nextIds()
        const envelope = slackEnvelope({
          shape: 'thread_reply',
          channel: 'C123',
          text: `<@${BOT}> over to you`,
          threadTs: THREAD,
          ids,
        })
        Object.assign(envelope.event as Record<string, unknown>, {
          user: BOT_B,
          bot_id: 'B0BOTB00002',
        })
        return { envelope, ts: ids.ts }
      },
    },
    {
      title: "bot B's edit that adds bot A's mention",
      envelope: () => {
        const ids = nextEditIds()
        return {
          envelope: editEnvelope({
            channel: 'C123',
            text: `<@${BOT}> over to you`,
            previousText: 'working',
            user: BOT_B,
            botId: 'B0BOTB00002',
            ids,
          }),
          ts: ids.ts,
        }
      },
    },
    {
      title: "bot A's own progress message, edited, in a sole thread",
      envelope: () => {
        const ids = nextEditIds()
        return {
          envelope: editEnvelope({
            channel: 'C123',
            text: `<@${BOT}> step 2 of 3`,
            previousText: 'step 1 of 3',
            threadTs: THREAD,
            user: BOT,
            botId: 'B0BOTA00001',
            ids,
          }),
          ts: ids.ts,
        }
      },
    },
  ]

  it.each(cases)('$title: refused before the bot id is asked', async ({ envelope }) => {
    await withServer({ threadState: 'sole' }, async ({ server, received }) => {
      const built = envelope()
      await runPosts(
        server,
        received,
        'C123',
        [{ envelope: built.envelope, answer: 'ignored', ts: built.ts, verify: 'not_required' }],
        null
      )
    })
  })
})

// ---------------------------------------------------------------------------
// Commands and enrollment (S8).
// ---------------------------------------------------------------------------

describe('S8 commands', () => {
  type CommandCase = {
    row: string
    title: string
    threadState: ThreadState
    posts: () => Post[]
    channel: string
    admitted: null | Admitted
  }
  const COMMAND_CASES: CommandCase[] = [
    {
      row: 'R35',
      title: 'a command that names the bot: handed off as the command, opensThread false',
      threadState: 'none',
      channel: 'C123',
      posts: () => [
        post(
          'ok',
          { shape: 'message', channel: 'C123', text: `<@${BOT}> /approve` },
          { verify: false }
        ),
      ],
      admitted: { kind: 'slack.message', content: '/approve', attachments: 0 },
    },
    {
      row: 'R35',
      title: 'a command in a one-to-one DM: handed off, opensThread false',
      threadState: 'none',
      channel: 'D123',
      posts: () => [
        post('ok', { shape: 'message', channel: 'D123', text: '/deny' }, { verify: false }),
      ],
      admitted: { kind: 'slack.message', content: '/deny', attachments: 0 },
    },
    {
      row: 'R36',
      title: 'a command without a mention in a channel: handed off for the notice',
      threadState: 'none',
      channel: 'C123',
      posts: () => [
        post('ok', { shape: 'message', channel: 'C123', text: '/approve' }, { verify: false }),
      ],
      admitted: { kind: 'slack.message', content: '/approve', attachments: 0 },
    },
    {
      row: 'R36',
      title: 'a command without a mention in a group DM: handed off for the notice',
      threadState: 'none',
      channel: 'G123',
      posts: () => [
        post(
          'ok',
          { shape: 'message', channel: 'G123', text: '/approve always' },
          { verify: false }
        ),
      ],
      admitted: { kind: 'slack.message', content: '/approve always', attachments: 0 },
    },
    {
      row: 'R36',
      title: 'a command without a mention in a sole thread: handed off as a command, not opened',
      threadState: 'sole',
      channel: 'C123',
      posts: () => [
        post(
          'ok',
          { shape: 'thread_reply', channel: 'C123', text: '/deny', threadTs: THREAD },
          { verify: false }
        ),
      ],
      admitted: { kind: 'slack.message', content: '/deny', attachments: 0, threadTs: THREAD },
    },
    {
      row: 'R37',
      title: 'a command that names bot B, top level: refused by bot A',
      threadState: 'none',
      channel: 'C123',
      posts: () => [
        post(
          'ignored',
          { shape: 'message', channel: 'C123', text: `<@${BOT_B}> /approve` },
          { verify: false }
        ),
      ],
      admitted: null,
    },
    {
      row: 'R37',
      title: 'a command that names bot B in a thread answered shared: refused by bot A',
      threadState: 'shared',
      channel: 'C123',
      posts: () => [
        post(
          'ignored',
          {
            shape: 'thread_reply',
            channel: 'C123',
            text: `<@${BOT_B}> /approve`,
            threadTs: THREAD,
          },
          { verify: false }
        ),
      ],
      admitted: null,
    },
  ]

  it.each(COMMAND_CASES)('$row: $title', async item => {
    await withServer({ threadState: item.threadState }, async ({ server, received }) => {
      await runPosts(server, received, item.channel, item.posts(), item.admitted)
    })
  })

  it('R39/R93: an edited command delivered only as message_changed is read with the command rules', async () => {
    await withServer({ threadState: 'none' }, async ({ server, received }) => {
      const ids = nextEditIds()
      const envelope = editEnvelope({
        channel: 'C123',
        text: `<@${BOT}> /approve`,
        previousText: `<@${BOT}> /aprove`,
        ids,
      })
      expect(await postSlack(server, envelope)).toEqual({ status: 200, body: { ok: true } })
      expect(verifyCalls()).toEqual([{ botIdentity: 'required', opensThread: false }])
      await waitForCount(received, 1)
      expect(received[0]!.body).toMatchObject({
        kind: 'slack.message',
        content: '/approve',
        providerEventId: `slack:T123:C123:${ids.ts}:edited:${ids.editedTs}`,
        providerMessageEditTs: ids.editedTs,
      })
    })
  })

  it('R39/R94: an edited command in a sole thread keeps the thread of event.message', async () => {
    await withServer({ threadState: 'sole' }, async ({ server, received }) => {
      const ids = nextEditIds()
      const envelope = editEnvelope({
        channel: 'C123',
        text: '/deny',
        previousText: '/dny',
        threadTs: THREAD,
        ids,
      })
      expect(await postSlack(server, envelope)).toEqual({ status: 200, body: { ok: true } })
      expect(verifyCalls()).toEqual([{ botIdentity: 'required', opensThread: false }])
      await waitForCount(received, 1)
      expect(received[0]!.body).toMatchObject({
        kind: 'slack.message',
        content: '/deny',
        threadTs: THREAD,
        providerMessageEditTs: ids.editedTs,
      })
    })
  })
})

describe('S8 enrollment', () => {
  it('R38: verify is admitted by the message gate: DM, own mention and a sole thread', async () => {
    await withServer({ threadState: 'sole' }, async ({ server, received }) => {
      const admitted = [
        {
          item: post(
            'ok',
            { shape: 'message', channel: 'D123', text: 'verify 111111' },
            { verify: false }
          ),
          nonce: '111111',
        },
        {
          item: post(
            'ok',
            { shape: 'message', channel: 'C123', text: `<@${BOT}> verify 222222` },
            { verify: false }
          ),
          nonce: '222222',
        },
        {
          item: post(
            'ok',
            { shape: 'app_mention', channel: 'C123', text: `<@${BOT}> verify 333333` },
            { verify: false }
          ),
          nonce: '333333',
        },
        {
          item: post(
            'ok',
            { shape: 'file_share', channel: 'D123', text: 'verify 444444' },
            { verify: false }
          ),
          nonce: '444444',
        },
        {
          item: post(
            'ok',
            { shape: 'thread_reply', channel: 'C123', text: 'verify 555555', threadTs: THREAD },
            { verify: false }
          ),
          nonce: '555555',
        },
      ]
      // As at the base, a reply also sent to the channel gives neither an enrollment nor
      // a message.
      const threadBroadcast = post(
        'ignored',
        {
          shape: 'thread_broadcast',
          channel: 'C123',
          text: `<@${BOT}> verify 666666`,
          threadTs: THREAD,
        },
        { verify: false }
      )

      for (const { item } of admitted) {
        expect(await postSlack(server, item.envelope)).toEqual({ status: 200, body: { ok: true } })
      }
      expect(await postSlack(server, threadBroadcast.envelope)).toEqual({
        status: 200,
        body: { ok: true, ignored: true },
      })
      expect(verifyCalls()).toEqual(
        [...admitted.map(({ item }) => item), threadBroadcast].map(expectedVerifyCall)
      )

      await waitForCount(received, admitted.length)
      expect(received).toHaveLength(admitted.length)
      for (const { item, nonce } of admitted) {
        const matches = received.filter(entry => entry.body.providerMessageTs === item.ts)
        expect(matches).toHaveLength(1)
        expect(matches[0]!.body).toMatchObject({ kind: 'slack.enrollment', nonce })
      }
      expect(received.some(entry => entry.body.providerMessageTs === threadBroadcast.ts)).toBe(
        false
      )
    })
  })

  it.each([
    {
      title: 'a bare verify in a channel, state none',
      threadState: 'none' as const,
      shape: 'message' as const,
      threadTs: undefined,
    },
    {
      title: 'a bare verify in a shared thread',
      threadState: 'shared' as const,
      shape: 'thread_reply' as const,
      threadTs: THREAD,
    },
    // An app_mention whose text does not mention the bot: the base's enrollment gate
    // admitted every app_mention (X10 removes it).
    {
      title: 'an app_mention with a bare verify in a channel, state none',
      threadState: 'none' as const,
      shape: 'app_mention' as const,
      threadTs: undefined,
    },
  ])('R38: $title is refused', async ({ threadState, shape, threadTs }) => {
    await withServer({ threadState }, async ({ server, received }) => {
      const item = post(
        'ignored',
        { shape, channel: 'C123', text: 'verify 123456', ...(threadTs ? { threadTs } : {}) },
        { verify: false }
      )
      await runPosts(server, received, 'C123', [item], null)
      expect(received.some(entry => entry.body.kind === 'slack.enrollment')).toBe(false)
    })
  })

  it('an edited verify gives no enrollment', async () => {
    await withServer({ threadState: 'none' }, async ({ server, received }) => {
      const ids = nextEditIds()
      const envelope = editEnvelope({
        channel: 'D123',
        text: 'verify 777777',
        previousText: 'verify 77777',
        ids,
      })
      // Neither an enrollment (edits are not enrollment events) nor a message (a `verify`
      // text is never handed off as a message), as at the base.
      await runPosts(
        server,
        received,
        'D123',
        [{ envelope, answer: 'ignored', ts: ids.ts, verify: false }],
        null
      )
      expect(received.some(entry => entry.body.kind === 'slack.enrollment')).toBe(false)
    })
  })
})
