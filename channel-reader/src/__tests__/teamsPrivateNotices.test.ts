import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamsAdapter } from '../channels/teams'
import { config } from '../config'
import type { TeamsMessageHandoff } from '../handoffServer'
import {
  AUTHORIZATION_UNAVAILABLE_NOTICE,
  AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP,
  ChannelReader,
  type ChannelReaderOptions,
  UNRESOLVED_NOTICE_GLOBAL_CAP,
} from '../main'
import { awaitQueuedHandoffs } from '../testSupport/awaitQueuedHandoffs'
import {
  adapterTestChannel,
  channelAdapterKey,
  channelCredentials,
} from '../testSupport/channelAdapterBinding'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const PROFILE_URL = 'https://profile.example.com'
const CHANNEL_ID = '19:channel-fixture@thread.tacv2'
const ROOT_ID = '1764500000001'
const THREAD = `${CHANNEL_ID};messageid=${ROOT_ID}`
const GROUP_ID = '19:group-fixture@thread.v2'
const PERSONAL_ID = 'a:personal-fixture'

const LINK_NOTICE =
  "I can't accept messages from this Teams account. Teams can recognize an already linked " +
  'organization account automatically; if it is not linked, open the profile UI, go to ' +
  'Social channels > Teams and choose Connect Teams. ' +
  `If you think you should already have access, contact your admin. ${PROFILE_URL}/channels/teams`
const GRANT_NOTICE = "You don't have access to me in this conversation. Ask your admin for access."
const NEUTRAL_NOTICE =
  "I can't accept messages from this account. If you think that is wrong, contact your administrator."

type Authorization = {
  authorized: false
  reason: 'unresolved' | 'error'
  noticeReason?: 'no_match' | 'missing_channel_grant'
}
/** The three answers that produce a notice, with its private and its public text. */
const NOTICES: Array<[string, Authorization, string, string]> = [
  [
    'link',
    { authorized: false, reason: 'unresolved', noticeReason: 'no_match' },
    LINK_NOTICE,
    NEUTRAL_NOTICE,
  ],
  [
    'grant',
    { authorized: false, reason: 'unresolved', noticeReason: 'missing_channel_grant' },
    GRANT_NOTICE,
    NEUTRAL_NOTICE,
  ],
  [
    'authorization',
    { authorized: false, reason: 'error' },
    AUTHORIZATION_UNAVAILABLE_NOTICE,
    AUTHORIZATION_UNAVAILABLE_NOTICE,
  ],
]
const UNLINKED = NOTICES[0]![1]
const UNDECIDED = NOTICES[2]![1]

/** Typed text that does not name the bot: in a shared conversation, the daily limit applies. */
const UNNAMED: Partial<TeamsMessageHandoff> = { mentionedTargetBot: false }

let activitySeq = 0
function handoff(
  conversation: 'channel' | 'groupChat' | 'untyped' | 'personal',
  userId = '29:user-a',
  overrides: Partial<TeamsMessageHandoff> = {}
): TeamsMessageHandoff {
  activitySeq += 1
  const activityId = `17645000020${activitySeq}`
  const conversations = {
    channel: { id: CHANNEL_ID, conversation: THREAD, root: ROOT_ID, type: 'channel' },
    groupChat: { id: GROUP_ID, conversation: GROUP_ID, root: null, type: 'groupChat' },
    untyped: { id: GROUP_ID, conversation: GROUP_ID, root: null, type: null },
    personal: { id: PERSONAL_ID, conversation: PERSONAL_ID, root: null, type: 'personal' },
  }
  const where = conversations[conversation]
  return {
    kind: 'teams.message',
    content: 'hello',
    providerUserId: userId,
    providerWorkspaceId: 'tenant-1',
    providerChannelId: where.id,
    providerConversationId: where.conversation,
    providerThreadRootId: where.root,
    providerChannelType: where.type,
    providerReplyToMessageId: activityId,
    providerSourceMessageId: activityId,
    providerEventId: `teams:tenant-1:${where.id}:${activityId}`,
    providerMessageId: activityId,
    serviceUrl: SERVICE_URL,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-a',
    },
    mentionedTargetBot: true,
    ...overrides,
  }
}

type ActivityPost = {
  conversationId: string
  targeted: boolean
  recipient?: string
  text: string
}
type Answer = () => Response | Promise<Response>
const posted: Answer = () => new Response(JSON.stringify({ id: 'activity-1' }), { status: 201 })
const REFUSAL_TEXT = 'fixture refusal text that must not be logged'
/** Bot Connector's error answer. */
const refused =
  (status: number): Answer =>
  () =>
    new Response(JSON.stringify({ error: { code: `Fixture${status}`, message: REFUSAL_TEXT } }), {
      status,
    })
const refusedWithText =
  (status: number): Answer =>
  () =>
    new Response(JSON.stringify({ error: `fixture_${status}` }), { status })

const previousProfileUrl = config.profileUiUrl
beforeEach(() => {
  config.profileUiUrl = PROFILE_URL
})
afterEach(() => {
  config.profileUiUrl = previousProfileUrl
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/**
 * A reader with one real Teams adapter per CommunicationChannel in
 * `channelNames`; the provider's HTTP API is the boundary.
 */
async function harness(
  authorization: Authorization,
  privateAnswer: Answer = posted,
  channelNames: string[] = ['teams-a'],
  replyInThreads?: boolean
) {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const provider = { token: true, private: privateAnswer, public: posted }
  const posts: ActivityPost[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.hostname === 'login.microsoftonline.com') {
        return provider.token
          ? new Response(JSON.stringify({ access_token: 'fixture-access-token', expires_in: 3600 }))
          : new Response(JSON.stringify({ error: 'invalid_client' }), { status: 401 })
      }
      const path = /\/v3\/conversations\/([^/]+)\/activities(\/[^/]+)?$/.exec(url.pathname)
      if (!path) throw new Error(`unexpected request to ${url.pathname}`)
      const body = JSON.parse(String(init?.body)) as { text: string; recipient?: { id: string } }
      const targeted = url.searchParams.get('isTargetedActivity') === 'true'
      posts.push({
        conversationId: decodeURIComponent(path[1]!),
        targeted,
        ...(body.recipient ? { recipient: body.recipient.id } : {}),
        text: body.text,
      })
      return targeted ? provider.private() : provider.public()
    })
  )

  const authorizeProviderMessage = vi.fn(async () => authorization)
  const agent = vi.fn()
  const channels = channelNames.map(name =>
    adapterTestChannel('teams', name, {
      spec: {
        teamsSettings: { appId: 'fixture-teams-app', tenantId: 'tenant-1', replyInThreads },
      },
    })
  )
  const adapters = new Map(
    channels.map(channel => [channelAdapterKey('teams', channel), new TeamsAdapter()])
  )
  const reader = new ChannelReader({
    rpcClient: {
      healthCheck: vi.fn(async () => true),
      sendMessage: agent,
      getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
      getCronResults: vi.fn(async () => []),
      acknowledgeCronResult: vi.fn(async () => undefined),
      authorizeProviderMessage,
    } as unknown as NonNullable<ChannelReaderOptions['rpcClient']>,
    notificationDeliveryClient: null,
    adapters,
    channels,
  })
  await reader.initializeAdapters(channelCredentials(channels))
  for (const adapter of adapters.values()) {
    await adapter.connect({
      teamsAppId: 'fixture-teams-app',
      teamsTenantId: 'tenant-1',
      teamsAppPassword: 'fixture-teams-app-password',
    })
  }
  awaitQueuedHandoffs(reader)
  return {
    provider,
    reader,
    posts,
    privatePosts: () => posts.filter(post => post.targeted),
    publicPosts: () => posts.filter(post => !post.targeted),
    authorizeProviderMessage,
    agent,
    warnLines: () => warn.mock.calls.map(call => String(call[0])),
    deliver: async (body: TeamsMessageHandoff): Promise<void> => {
      await expect(reader.handleTeamsHandoff(body)).resolves.toEqual({ ok: true })
    },
  }
}

describe('notices in a Teams shared conversation', () => {
  it.each(NOTICES)(
    'the %s notice goes to the person alone, in the thread',
    async (_n, answer, text) => {
      const h = await harness(answer)

      await h.deliver(handoff('channel'))

      expect(h.posts).toEqual([
        { conversationId: THREAD, targeted: true, recipient: '29:user-a', text },
      ])
    }
  )

  it('a root post whose conversation id has no thread gets the notice in its thread', async () => {
    const h = await harness(UNLINKED)

    await h.deliver(handoff('channel', '29:user-a', { providerConversationId: CHANNEL_ID }))

    expect(h.posts.map(post => post.conversationId)).toEqual([THREAD])
    expect(h.posts[0]!.targeted).toBe(true)
  })

  it('a channel answered at the top level: a new post gets the notice there, a reply in its thread', async () => {
    const h = await harness(UNLINKED, posted, ['teams-a'], false)

    await h.deliver(
      handoff('channel', '29:user-a', {
        providerConversationId: CHANNEL_ID,
        providerMessageId: ROOT_ID,
        providerSourceMessageId: ROOT_ID,
      })
    )
    await h.deliver(handoff('channel', '29:user-b'))

    expect(h.posts).toEqual([
      { conversationId: CHANNEL_ID, targeted: true, recipient: '29:user-a', text: LINK_NOTICE },
      { conversationId: THREAD, targeted: true, recipient: '29:user-b', text: LINK_NOTICE },
    ])
  })

  it.each(['groupChat', 'untyped'] as const)(
    'a chat that is not personal gets it in the chat (%s)',
    async conversation => {
      const h = await harness(UNLINKED)

      await h.deliver(handoff(conversation))

      expect(h.posts).toEqual([
        { conversationId: GROUP_ID, targeted: true, recipient: '29:user-a', text: LINK_NOTICE },
      ])
    }
  )

  it('the authorization notice is limited per person and minute', async () => {
    vi.useFakeTimers()
    const h = await harness(UNDECIDED)

    await h.deliver(handoff('channel', '29:user-a'))
    await h.deliver(handoff('channel', '29:user-b'))
    await h.deliver(handoff('channel', '29:user-a'))
    expect(h.posts.map(post => post.recipient)).toEqual(['29:user-a', '29:user-b'])

    await vi.advanceTimersByTimeAsync(60_001)
    await h.deliver(handoff('channel', '29:user-a'))
    expect(h.posts.map(post => post.recipient)).toEqual(['29:user-a', '29:user-b', '29:user-a'])
  })

  it.each(NOTICES)(
    'the %s notice in a personal chat is a normal message',
    async (_n, answer, text) => {
      const h = await harness(answer)

      await h.deliver(handoff('personal'))

      expect(h.posts).toEqual([{ conversationId: PERSONAL_ID, targeted: false, text }])
    }
  )

  it('an unlinked person who types an unnamed command gets the link notice only', async () => {
    const h = await harness(UNLINKED)

    await h.deliver(
      handoff('channel', '29:user-a', { content: '/approve', mentionedTargetBot: false })
    )

    expect(h.posts).toEqual([
      { conversationId: THREAD, targeted: true, recipient: '29:user-a', text: LINK_NOTICE },
    ])
    expect(h.agent).not.toHaveBeenCalled()
  })
})

describe('the repeat rule of the unresolved notice on Teams', () => {
  it.each<[string, Parameters<typeof handoff>[0], Partial<TeamsMessageHandoff>, number]>([
    ['a channel message that names the bot', 'channel', {}, 5],
    ['a group chat message that names the bot', 'groupChat', {}, 5],
    [
      'a press in a channel',
      'channel',
      { mentionedTargetBot: false, providerSourceMessageId: '1764500000003' },
      5,
    ],
    ['a personal chat', 'personal', UNNAMED, 5],
    ['a channel reply that does not name the bot', 'channel', UNNAMED, 1],
    ['a group chat message that does not name the bot', 'groupChat', UNNAMED, 1],
    ['a bare /approve in a channel', 'channel', { ...UNNAMED, content: '/approve' }, 1],
  ])('%s', async (_name, conversation, overrides, sent) => {
    const h = await harness(UNLINKED)

    for (let i = 0; i < 6; i += 1) await h.deliver(handoff(conversation, '29:user-a', overrides))

    expect(h.authorizeProviderMessage).toHaveBeenCalledTimes(6)
    expect(h.posts.map(post => post.text)).toEqual(Array(sent).fill(LINK_NOTICE))
    // The notice is the person's alone, except in the chat only they are in.
    expect(h.privatePosts()).toHaveLength(conversation === 'personal' ? 0 : sent)
  })

  it('a refused private notice posts one public text a day and uses one of the five', async () => {
    vi.useFakeTimers()
    const h = await harness(UNLINKED, refused(403))

    for (let i = 0; i < 7; i += 1) await h.deliver(handoff('channel'))
    expect(h.authorizeProviderMessage).toHaveBeenCalledTimes(7)
    expect(h.privatePosts()).toHaveLength(5)
    expect(h.publicPosts().map(post => post.text)).toEqual([NEUTRAL_NOTICE])

    // The next hour has its own five; the public text of the day is spent.
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
    for (let i = 0; i < 7; i += 1) await h.deliver(handoff('channel'))
    expect(h.privatePosts()).toHaveLength(10)
    expect(h.publicPosts()).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000)
    await h.deliver(handoff('channel'))
    expect(h.publicPosts()).toHaveLength(2)
  })

  it('a private notice with an unknown outcome uses one of the five and holds nothing back', async () => {
    const h = await harness(UNLINKED, refused(500))

    await h.deliver(handoff('channel'))
    h.provider.private = posted
    for (let i = 0; i < 6; i += 1) await h.deliver(handoff('channel'))

    expect(h.authorizeProviderMessage).toHaveBeenCalledTimes(7)
    expect(h.privatePosts()).toHaveLength(5)
    expect(h.publicPosts()).toEqual([])
  })
})

describe('refused, unknown, not sent', () => {
  describe.each(NOTICES)('%s notice', (name, answer, privateText, publicText) => {
    it.each([400, 403, 404])('a %i answer posts one public text', async status => {
      const h = await harness(answer, refused(status))

      await h.deliver(handoff('channel', '29:user-a'))
      await h.deliver(handoff('channel', '29:user-b'))

      // Witness: both people were tried in private first.
      expect(h.privatePosts().map(post => [post.recipient, post.text])).toEqual([
        ['29:user-a', privateText],
        ['29:user-b', privateText],
      ])
      expect(h.publicPosts()).toEqual([
        { conversationId: THREAD, targeted: false, text: publicText },
      ])
      expect(publicText).not.toMatch(/https?:|link|access|admin for/i)
    })

    it('two people refused at once share one public text', async () => {
      const waiting: Array<() => void> = []
      const h = await harness(
        answer,
        () => new Promise(resolve => waiting.push(() => resolve(refused(403)() as Response)))
      )

      // Two threads of one channel are separate queues, so both sends are open together.
      const both = [
        h.deliver(handoff('channel', '29:user-a')),
        h.deliver(
          handoff('channel', '29:user-b', {
            providerConversationId: `${CHANNEL_ID};messageid=1764500000002`,
            providerThreadRootId: '1764500000002',
          })
        ),
      ]
      await vi.waitFor(() => expect(waiting).toHaveLength(2))
      waiting.forEach(answerIt => answerIt())
      await Promise.all(both)

      expect(h.publicPosts().map(post => post.text)).toEqual([publicText])
    })

    it('a public text in one conversation does not hold back another one', async () => {
      const h = await harness(answer, refused(403))
      const otherChannel = '19:other-channel-fixture@thread.tacv2'
      const otherThread = `${otherChannel};messageid=${ROOT_ID}`

      await h.deliver(handoff('channel'))
      await h.deliver(
        handoff('channel', '29:user-b', {
          providerChannelId: otherChannel,
          providerConversationId: otherThread,
        })
      )

      expect(h.publicPosts()).toEqual([
        { conversationId: THREAD, targeted: false, text: publicText },
        { conversationId: otherThread, targeted: false, text: publicText },
      ])
    })

    it('each app posts its own public text in a conversation they share', async () => {
      const h = await harness(answer, refused(403), ['teams-a', 'teams-b'])

      await h.deliver(handoff('channel', '29:user-a'))
      // Another person: the private limit of the authorization notice has no app in it.
      await h.deliver(
        handoff('channel', '29:user-b', {
          providerTarget: {
            hostRef: 'test-host',
            communicationChannelNamespace: 'channels',
            communicationChannelName: 'teams-b',
          },
        })
      )

      expect(h.privatePosts().map(post => post.recipient)).toEqual(['29:user-a', '29:user-b'])
      expect(h.publicPosts()).toEqual([
        { conversationId: THREAD, targeted: false, text: publicText },
        { conversationId: THREAD, targeted: false, text: publicText },
      ])
    })

    it.each([
      ['408', refused(408)],
      ['500', refused(500)],
      ['503', refused(503)],
      [
        'timeout',
        () => {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
        },
      ],
      [
        'network error',
        () => {
          throw new TypeError('fetch failed')
        },
      ],
    ] as Array<[string, Answer]>)('%s: nothing else is sent', async (_case, privateAnswer) => {
      const h = await harness(answer, privateAnswer)

      await h.deliver(handoff('channel'))
      await h.deliver(handoff('channel'))

      // Witness: the private request was made. An unknown outcome does not hold back
      // the next link or grant notice of a message that names the bot.
      expect(h.privatePosts()).toHaveLength(name === 'authorization' ? 1 : 2)
      expect(h.authorizeProviderMessage).toHaveBeenCalledTimes(2)
      expect(h.publicPosts()).toEqual([])
    })

    it.each([401, 429])(
      'a %i answer posts nothing public and is tried again after a minute',
      async status => {
        vi.useFakeTimers()
        const h = await harness(answer, refused(status))

        await h.deliver(handoff('channel'))
        await h.deliver(handoff('channel'))
        expect(h.privatePosts()).toHaveLength(1)

        await vi.advanceTimersByTimeAsync(60_001)
        h.provider.private = posted
        await h.deliver(handoff('channel'))

        expect(h.privatePosts()).toHaveLength(2)
        expect(h.publicPosts()).toEqual([])
      }
    )
  })

  it('an unknown result of an unnamed message holds the person for the whole day, not for the retry minute', async () => {
    vi.useFakeTimers()
    const h = await harness(UNLINKED, refused(500))

    await h.deliver(handoff('channel', '29:user-a', UNNAMED))
    await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000)
    await h.deliver(handoff('channel', '29:user-a', UNNAMED))
    expect(h.authorizeProviderMessage).toHaveBeenCalledTimes(2)
    expect(h.privatePosts()).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 1)
    await h.deliver(handoff('channel', '29:user-a', UNNAMED))
    expect(h.privatePosts()).toHaveLength(2)
    expect(h.publicPosts()).toEqual([])
  })

  it('no token: nothing is posted, and the notice is tried again after a minute', async () => {
    vi.useFakeTimers()
    const h = await harness(UNLINKED)
    h.provider.token = false

    await h.deliver(handoff('channel'))
    expect(h.posts).toEqual([])
    // Witness: the send was attempted and failed on the token.
    expect(h.warnLines().filter(line => line.includes('sender_notice_failed'))).toHaveLength(1)

    h.provider.token = true
    await h.deliver(handoff('channel'))
    expect(h.posts).toEqual([])
    await vi.advanceTimersByTimeAsync(60_001)
    await h.deliver(handoff('channel'))
    expect(h.posts.map(post => post.targeted)).toEqual([true])
  })

  it('no usable service URL: nothing is posted, and the notice is tried again after a minute', async () => {
    vi.useFakeTimers()
    const h = await harness(UNLINKED)
    const unsupported = { serviceUrl: 'https://files.example.com/amer/' }

    await h.deliver(handoff('channel', '29:user-a', unsupported))
    expect(h.posts).toEqual([])
    expect(h.warnLines().filter(line => line.includes('sender_notice_failed'))).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(60_001)
    await h.deliver(handoff('channel'))
    expect(h.posts.map(post => post.targeted)).toEqual([true])
  })

  it.each(NOTICES)(
    'a public %s text that fails is logged and not retried',
    async (_name, answer) => {
      const h = await harness(answer, refused(403))
      h.provider.public = refused(500)

      await h.deliver(handoff('channel', '29:user-a'))
      await h.deliver(handoff('channel', '29:user-b'))

      expect(h.privatePosts()).toHaveLength(2)
      expect(h.publicPosts()).toHaveLength(1)
      const failures = h.warnLines().filter(line => line.includes('public_sender_notice_failed'))
      expect(failures).toHaveLength(1)
      expect(failures[0]).not.toContain('29:user')
      expect(JSON.parse(failures[0]!)).toMatchObject({
        httpStatus: 500,
        providerCode: 'Fixture500',
      })
    }
  )

  it("a refused private notice logs its status and the provider's code, not the provider's text", async () => {
    const h = await harness(UNLINKED, refused(403))

    await h.deliver(handoff('channel'))

    const failures = h.warnLines().filter(line => line.includes('sender_notice_failed'))
    expect(failures).toHaveLength(1)
    // Witness for the absences below: the failed send wrote its line.
    expect(JSON.parse(failures[0]!)).toMatchObject({
      msg: 'sender_notice_failed',
      name: 'TeamsActivityError',
      message: 'teams_activity_failed_403',
      httpStatus: 403,
      providerCode: 'Fixture403',
    })
    for (const line of h.warnLines()) {
      expect(line).not.toContain(REFUSAL_TEXT)
      expect(line).not.toContain('[object Object]')
      expect(line).not.toContain('fixture-access-token')
      expect(line).not.toContain(LINK_NOTICE)
    }
  })

  it('a string error answer keeps its message', async () => {
    const h = await harness(UNLINKED, refusedWithText(403))

    await h.deliver(handoff('channel'))

    const failures = h.warnLines().filter(line => line.includes('sender_notice_failed'))
    expect(failures).toHaveLength(1)
    expect(JSON.parse(failures[0]!)).toMatchObject({
      message: 'fixture_403',
      httpStatus: 403,
      providerCode: null,
    })
  })

  it('an answer that never arrives logs no status', async () => {
    const h = await harness(UNLINKED, () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    })

    await h.deliver(handoff('channel'))

    const failures = h.warnLines().filter(line => line.includes('sender_notice_failed'))
    expect(failures).toHaveLength(1)
    expect(JSON.parse(failures[0]!)).toMatchObject({ httpStatus: null, providerCode: null })
  })

  it('public texts count towards the cap of the link and grant notices', async () => {
    const h = await harness(UNLINKED, refused(403))

    // One private and one public record; the rest are private records.
    for (let i = 0; i < UNRESOLVED_NOTICE_GLOBAL_CAP + 3; i += 1) {
      await h.deliver(handoff('channel', `29:user-${i}`, UNNAMED))
    }

    expect(h.authorizeProviderMessage).toHaveBeenCalledTimes(UNRESOLVED_NOTICE_GLOBAL_CAP + 3)
    expect(h.privatePosts()).toHaveLength(UNRESOLVED_NOTICE_GLOBAL_CAP - 1)
    expect(h.publicPosts()).toHaveLength(1)
    expect(
      h.warnLines().filter(line => line.includes('Unresolved-sender notice cap'))
    ).toHaveLength(1)
  })

  it('a refusal that meets the cap posts no public text', async () => {
    const h = await harness(UNLINKED)
    for (let i = 0; i < UNRESOLVED_NOTICE_GLOBAL_CAP - 1; i += 1) {
      await h.deliver(handoff('channel', `29:user-${i}`, UNNAMED))
    }
    h.provider.private = refused(403)

    await h.deliver(handoff('channel', '29:user-last', UNNAMED))

    expect(h.privatePosts()).toHaveLength(UNRESOLVED_NOTICE_GLOBAL_CAP)
    expect(h.publicPosts()).toEqual([])
    expect(
      h.warnLines().filter(line => line.includes('Unresolved-sender notice cap'))
    ).toHaveLength(1)
  })

  it('public texts count towards the cap of the authorization notice', async () => {
    const h = await harness(UNDECIDED, refused(403))

    for (let i = 0; i < AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP + 1; i += 1) {
      await h.deliver(handoff('channel', `29:user-${i}`))
    }

    expect(h.privatePosts()).toHaveLength(AUTHORIZATION_UNAVAILABLE_NOTICE_GLOBAL_CAP - 1)
    expect(h.publicPosts()).toHaveLength(1)
    expect(h.warnLines().filter(line => line.includes('"notice":"suppressed_cap"'))).toHaveLength(2)
  })
})
