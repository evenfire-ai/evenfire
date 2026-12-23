import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterTestChannel, channelCredentials } from '../src/testSupport/channelAdapterBinding'
import type { Attachment, ChannelAdapter } from '../src/types'

// Provider clients with no network, so the real adapters run under the reader.
const providers = vi.hoisted(() => ({
  slack: {
    postMessage: undefined as unknown as ReturnType<typeof vi.fn>,
    uploadV2: undefined as unknown as ReturnType<typeof vi.fn>,
    /** The bot token of each post, in order. */
    postTokens: [] as string[],
  },
  telegram: {
    sendMessage: undefined as unknown as ReturnType<typeof vi.fn>,
    sendPhoto: undefined as unknown as ReturnType<typeof vi.fn>,
    sendDocument: undefined as unknown as ReturnType<typeof vi.fn>,
  },
}))

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function (token: string) {
    return {
      auth: {
        test: vi.fn().mockResolvedValue({ user: 'bot', user_id: 'U_BOT', team_id: 'T123' }),
      },
      chat: {
        postMessage: (args: unknown) => {
          providers.slack.postTokens.push(token)
          return providers.slack.postMessage(args)
        },
        update: vi.fn(),
      },
      files: { uploadV2: providers.slack.uploadV2 },
    }
  }),
}))

vi.mock('grammy', () => ({
  Bot: vi.fn().mockImplementation(function () {
    return {
      on: vi.fn(),
      catch: vi.fn(),
      start: vi.fn((options?: { onStart?: (info: { username: string; id: number }) => void }) => {
        options?.onStart?.({ username: 'test_bot', id: 888001 })
        return Promise.resolve()
      }),
      stop: vi.fn().mockResolvedValue(undefined),
      api: providers.telegram,
    }
  }),
  InputFile: vi.fn().mockImplementation(function (_data: unknown, name: string) {
    return { name }
  }),
}))

type Medium = 'slack' | 'teams' | 'telegram' | 'email'

const CHANNEL: Record<Medium, string> = {
  slack: 'D123',
  teams: '19:general@thread.tacv2',
  telegram: '424242',
  email: 'person@example.com',
}
const ATTACHMENTS_FAILED = 'One or more attachments could not be delivered.'
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const MINUTE = 60 * 1000
const POLL = 2 * 1000

const PHOTO: Attachment = {
  id: 'photo-1',
  kind: 'image',
  mimeType: 'image/jpeg',
  encoding: 'base64',
  dataBase64: 'AA==',
  filename: 'one.jpg',
}
const DOCUMENT: Attachment = {
  id: 'document-1',
  kind: 'file',
  mimeType: 'text/plain',
  encoding: 'base64',
  dataBase64: Buffer.from('file contents').toString('base64'),
  filename: 'result.txt',
  sourceTool: 'workflow_result',
}

let ChannelReader: typeof import('../src/main').ChannelReader
let SlackAdapter: typeof import('../src/channels/slack').SlackAdapter
let TeamsAdapter: typeof import('../src/channels/teams').TeamsAdapter
let TelegramAdapter: typeof import('../src/channels/telegram').TelegramAdapter
let EmailAdapter: typeof import('../src/channels/email').EmailAdapter
let runErrorText: typeof import('../src/channels/slackText').runErrorText
// Loaded after CLERUM_DEV_MODE is set: the client reads the config when it loads.
let RPCClient: typeof import('../src/rpcClient').RPCClient

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  process.env.CLERUM_TELEGRAM_STARTUP_STABILITY_MS = '0'
  ;({ ChannelReader } = await import('../src/main'))
  ;({ SlackAdapter } = await import('../src/channels/slack'))
  ;({ TeamsAdapter } = await import('../src/channels/teams'))
  ;({ TelegramAdapter } = await import('../src/channels/telegram'))
  ;({ EmailAdapter } = await import('../src/channels/email'))
  ;({ runErrorText } = await import('../src/channels/slackText'))
  ;({ RPCClient } = await import('../src/rpcClient'))
})

/** Every text posted to Teams, in order. One that `teamsRefuses` accepts gets an HTTP 500. */
let teamsPosts: string[]
let teamsRefuses: (text: string) => boolean
let errors: ReturnType<typeof vi.spyOn>
let warns: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  let ids = 0
  providers.slack.postMessage = vi.fn(async () => ({ ok: true, ts: `1710000000.00000${++ids}` }))
  providers.slack.uploadV2 = vi.fn(async () => ({ ok: true }))
  providers.slack.postTokens.length = 0
  providers.telegram.sendMessage = vi.fn(async () => ({ message_id: ++ids }))
  providers.telegram.sendPhoto = vi.fn(async () => ({ message_id: ++ids }))
  providers.telegram.sendDocument = vi.fn(async () => ({ message_id: ++ids }))
  teamsPosts = []
  teamsRefuses = () => false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown, init?: { body?: unknown }) => {
      if (!String(url).startsWith(SERVICE_URL)) {
        return Response.json({ access_token: 'fake-test-token', expires_in: 3600 })
      }
      const { text } = JSON.parse(String(init?.body)) as { text: string }
      teamsPosts.push(text)
      return teamsRefuses(text)
        ? Response.json({ error: { code: 'ServiceError' } }, { status: 500 })
        : Response.json({ id: `activity-${++ids}` })
    })
  )
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  warns = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  errors.mockRestore()
  warns.mockRestore()
})

async function connectedAdapter(medium: Medium): Promise<ChannelAdapter> {
  switch (medium) {
    case 'slack': {
      const slack = new SlackAdapter()
      await slack.connect({ slackBotToken: 'xoxb-fake-test-token' })
      return slack
    }
    case 'teams': {
      const teams = new TeamsAdapter()
      await teams.connect({
        teamsAppId: 'fixture-app-id',
        teamsAppPassword: 'fixture-password',
        teamsTenantId: 'fixture-tenant',
      })
      teams.rememberConversation(CHANNEL.teams, SERVICE_URL)
      return teams
    }
    case 'telegram': {
      const telegram = new TelegramAdapter()
      await telegram.connect({ telegramBotToken: 'fake-test-token' })
      return telegram
    }
    case 'email':
      return new EmailAdapter()
  }
}

function scheduled(
  medium: Medium,
  response: string,
  options: { id?: string; attachments?: Attachment[]; timestamp?: string } = {}
) {
  return {
    id: options.id ?? 'result-1',
    origin: { channelType: medium, channelId: CHANNEL[medium], sender: 'sender-1' },
    response,
    ...(options.attachments ? { attachments: options.attachments } : {}),
    cronJobId: 'job-1',
    cronJobName: 'Nightly report',
    // The time mcp-host stored the result. Its age decides whether a Slack
    // result of which nothing was posted is told (R1-H1).
    timestamp: options.timestamp ?? new Date().toISOString(),
  }
}

/** A result stored 11 minutes ago: past the silent retries of a Slack result. */
const old = (): string => new Date(Date.now() - 11 * MINUTE).toISOString()

async function setup(results: Array<ReturnType<typeof scheduled>>, only?: ChannelAdapter) {
  const medium = results[0]!.origin.channelType
  const adapter = only ?? (await connectedAdapter(medium))
  const sendMessage = vi.spyOn(adapter, 'sendMessage')
  const rpc = {
    getBaseUrl: () => 'http://mcp-host.test',
    getCronResults: vi.fn(async () => results),
    acknowledgeCronResult: vi.fn(async (_id: string, _origin: unknown) => undefined),
  }
  const reader = new ChannelReader({
    rpcClient: rpc as never,
    notificationDeliveryClient: null,
    adapters: new Map([[medium, adapter]]),
  })
  const inside = reader as unknown as {
    pollCronResults(): Promise<void>
    cleanupStaleApprovals(): void
    cronResultAttempts: Map<string, { at: number; posted: boolean }>
    adapters: Map<string, ChannelAdapter>
  }
  return {
    rpc,
    sendMessage,
    attempts: inside.cronResultAttempts,
    adapters: inside.adapters,
    poll: () => inside.pollCronResults(),
    sweep: () => inside.cleanupStaleApprovals(),
    acknowledged: () => rpc.acknowledgeCronResult.mock.calls.map(call => call[0]),
  }
}

const logged = (msg: string): Array<Record<string, unknown>> =>
  errors.mock.calls
    .map((call: unknown[]) => String(call[0]))
    .filter((line: string) => line.startsWith('{'))
    .map((line: string) => JSON.parse(line) as Record<string, unknown>)
    .filter((line: Record<string, unknown>) => line.msg === msg)

const slackPosts = () =>
  providers.slack.postMessage.mock.calls.map(call => (call[0] as { text: string }).text)
const telegramPosts = () => providers.telegram.sendMessage.mock.calls.map(call => String(call[1]))

function slackRefusal(error = 'internal_error'): Error {
  return Object.assign(new Error(`An API error occurred: ${error}`), {
    code: 'slack_webapi_platform_error',
    data: { ok: false, error },
  })
}

describe('scheduled results on Slack', () => {
  it('a short result is one post and is acknowledged', async () => {
    const h = await setup([scheduled('slack', 'All good.')])
    await h.poll()

    expect(slackPosts()).toEqual(['All good.'])
    expect(providers.slack.postMessage.mock.calls[0]![0]).toMatchObject({
      channel: CHANNEL.slack,
      blocks: [{ type: 'markdown', text: 'All good.' }],
    })
    expect(h.acknowledged()).toEqual(['result-1'])
  })

  it('a long result whose later piece fails ends in the error text and is acknowledged', async () => {
    const h = await setup([scheduled('slack', `${'review '.repeat(4_500)}end`)])
    providers.slack.postMessage
      .mockResolvedValueOnce({ ok: true, ts: '1710000001.000001' })
      .mockRejectedValueOnce(slackRefusal())
    await h.poll()

    expect(slackPosts()).toHaveLength(3)
    expect(slackPosts().at(-1)).toBe(runErrorText(true))
    expect(h.acknowledged()).toEqual(['result-1'])
  })

  // T-H1-1 (R1-H1, reverses R182): the post of a short result throws once.
  // Nothing of it is in the channel and the code can clear, so no error text
  // is posted and the result is not acknowledged; the attempt a minute later
  // posts it and acknowledges it.
  it.each(['internal_error', 'invalid_blocks'])(
    'a short result whose post fails once (%s) is not told and is posted a minute later (T-H1-1)',
    async code => {
      vi.useFakeTimers()
      const h = await setup([scheduled('slack', 'All good.')])
      providers.slack.postMessage.mockRejectedValueOnce(slackRefusal(code))
      await h.poll()

      // Witness: the post was tried; nothing else was written.
      expect(slackPosts()).toEqual(['All good.'])
      expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()
      expect(logged('cron_result_deliver_failed')).toMatchObject([
        { cronResultId: 'result-1', message: 'slack_cron_result_unposted' },
      ])

      vi.advanceTimersByTime(MINUTE)
      await h.poll()
      expect(slackPosts()).toEqual(['All good.', 'All good.'])
      expect(h.acknowledged()).toEqual(['result-1'])
      expect(h.rpc.acknowledgeCronResult).toHaveBeenCalledTimes(1)
    }
  )

  // T-H1-2 (R1-H1): Slack refuses the result's block every time. It is tried
  // once a minute without a word while it is under 10 minutes old; the attempt
  // at 10 minutes tells the error text, which has no block, and acknowledges.
  it('a result Slack always refuses is tried without a word for 10 minutes, then told and acknowledged (T-H1-2)', async () => {
    vi.useFakeTimers()
    const h = await setup([scheduled('slack', 'All good.')])
    let ids = 0
    providers.slack.postMessage.mockImplementation(async (args: { blocks?: unknown }) => {
      if (args.blocks) throw slackRefusal('invalid_blocks')
      return { ok: true, ts: `1710000002.00000${++ids}` }
    })
    await h.poll()
    for (let elapsed = POLL; elapsed < 10 * MINUTE; elapsed += POLL) {
      vi.advanceTimersByTime(POLL)
      await h.poll()
    }

    // At 9 min 58 s: the attempts at 0, 60, ..., 540 s.
    expect(slackPosts()).toEqual(Array.from({ length: 10 }, () => 'All good.'))
    expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()

    vi.advanceTimersByTime(POLL)
    await h.poll()
    expect(slackPosts()).toHaveLength(12)
    expect(slackPosts().slice(-2)).toEqual(['All good.', runErrorText(true)])
    expect(h.acknowledged()).toEqual(['result-1'])
  })

  // T-H1-3 (R1-H1): the edges of the 10 minutes. A timestamp that does not
  // parse is told at once.
  it.each([
    {
      age: '10 min - 1 ms',
      stamp: () => new Date(Date.now() - (10 * MINUTE - 1)).toISOString(),
      told: false,
    },
    {
      age: 'exactly 10 min',
      stamp: () => new Date(Date.now() - 10 * MINUTE).toISOString(),
      told: true,
    },
    { age: 'not a date', stamp: () => 'not-a-date', told: true },
  ])('a result $age old whose post fails once is told: $told (T-H1-3)', async ({ stamp, told }) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-16T04:43:00.000Z'))
    const h = await setup([scheduled('slack', 'All good.', { timestamp: stamp() })])
    providers.slack.postMessage.mockRejectedValueOnce(slackRefusal())
    await h.poll()

    if (told) {
      expect(slackPosts()).toEqual(['All good.', runErrorText(true)])
      expect(h.acknowledged()).toEqual(['result-1'])
      expect(h.rpc.acknowledgeCronResult).toHaveBeenCalledTimes(1)
    } else {
      // Witness: the post was tried.
      expect(slackPosts()).toEqual(['All good.'])
      expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()
      expect(logged('cron_result_deliver_failed')).toMatchObject([{ cronResultId: 'result-1' }])
    }
  })

  it('a result that Slack took in part is acknowledged even when the error text fails', async () => {
    const h = await setup([scheduled('slack', `${'review '.repeat(4_500)}end`)])
    providers.slack.postMessage
      .mockResolvedValueOnce({ ok: true, ts: '1710000001.000001' })
      .mockRejectedValue(slackRefusal())
    await h.poll()

    expect(slackPosts()).toHaveLength(3)
    expect(h.acknowledged()).toEqual(['result-1'])
  })

  it('a result with no text whose attachment fails is not acknowledged', async () => {
    const h = await setup([scheduled('slack', '', { attachments: [PHOTO] })])
    h.sendMessage.mockRejectedValueOnce(slackRefusal())
    await h.poll()

    expect(h.sendMessage.mock.calls.map(call => call.slice(1))).toEqual([
      ['', undefined, [PHOTO], { runId: 'result-1' }],
    ])
    expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()
    expect(logged('cron_result_deliver_failed')).toMatchObject([
      { cronResultId: 'result-1', channelType: 'slack' },
    ])
  })

  it.each([
    // A code that can clear: no error text for a result under 10 minutes old (R1-H1).
    { code: 'internal_error', posts: () => ['All good.'] },
    // A permanent code: the error text is still tried.
    { code: 'channel_not_found', posts: () => ['All good.', runErrorText(false)] },
  ])('a result that cannot be posted ($code) is not acknowledged', async ({ code, posts }) => {
    const h = await setup([scheduled('slack', 'All good.')])
    providers.slack.postMessage.mockRejectedValue(slackRefusal(code))
    await h.poll()

    expect(slackPosts()).toEqual(posts())
    expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()
    expect(logged('cron_result_deliver_failed')).toMatchObject([{ cronResultId: 'result-1' }])
  })

  it('a result sent while Slack is disconnected is not acknowledged', async () => {
    const h = await setup([scheduled('slack', 'All good.')], new SlackAdapter())
    await h.poll()

    // Only the result: no error text for a result under 10 minutes old (R1-H1).
    expect(h.sendMessage).toHaveBeenCalledTimes(1)
    expect(slackPosts()).toEqual([])
    expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()
  })

  it('the attachments go after the pieces, and their failure is logged and acknowledged', async () => {
    const h = await setup([scheduled('slack', 'All good.', { attachments: [PHOTO] })])
    h.sendMessage.mockResolvedValueOnce('1710000001.000001').mockRejectedValueOnce(slackRefusal())
    await h.poll()

    expect(h.sendMessage.mock.calls.map(call => [call[1], call[3]])).toEqual([
      ['All good.', undefined],
      ['', [PHOTO]],
    ])
    expect(logged('attachment_delivery_failed')).toMatchObject([{ cronResultId: 'result-1' }])
    expect(h.acknowledged()).toEqual(['result-1'])
  })

  // T-H1-4 (R1-H1)
  it('the attachments also follow the error text of a result older than 10 minutes, and none follow a result not posted (T-H1-4)', async () => {
    const h = await setup([
      scheduled('slack', 'First.', { id: 'told', attachments: [PHOTO], timestamp: old() }),
      scheduled('slack', 'Second.', { id: 'unposted', attachments: [DOCUMENT] }),
    ])
    h.sendMessage
      .mockRejectedValueOnce(slackRefusal())
      .mockResolvedValueOnce('1710000001.000001')
      .mockResolvedValueOnce('1710000001.000002')
      .mockRejectedValueOnce(slackRefusal())
    await h.poll()

    expect(h.sendMessage.mock.calls.map(call => [call[1], call[3]])).toEqual([
      ['First.', undefined],
      [runErrorText(true), undefined],
      ['', [PHOTO]],
      ['Second.', undefined],
    ])
    expect(h.acknowledged()).toEqual(['told'])
  })

  it('a result with no text is acknowledged: nothing of it is missing', async () => {
    const h = await setup([scheduled('slack', '')])
    await h.poll()

    expect(h.acknowledged()).toEqual(['result-1'])
    expect(slackPosts()).toEqual([])
  })

  describe('that are one code fence over 12,000 characters', () => {
    const FENCE = `\`\`\`\n${'0123456789\n'.repeat(1_300)}\`\`\``

    it('are one upload with no message, acknowledged', async () => {
      const h = await setup([scheduled('slack', FENCE)])
      await h.poll()

      expect(providers.slack.uploadV2).toHaveBeenCalledTimes(1)
      expect(slackPosts()).toEqual([])
      expect(h.acknowledged()).toEqual(['result-1'])
    })

    // T-H1-5 (R1-H1): nothing of the result landed, as for a failed post.
    it('are not told and not acknowledged when the upload fails under 10 minutes (T-H1-5)', async () => {
      const h = await setup([scheduled('slack', FENCE)])
      providers.slack.uploadV2.mockRejectedValue(slackRefusal())
      await h.poll()

      // Witness: the upload was tried.
      expect(providers.slack.uploadV2).toHaveBeenCalledTimes(1)
      expect(slackPosts()).toEqual([])
      expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()
      expect(logged('cron_result_deliver_failed')).toMatchObject([{ cronResultId: 'result-1' }])
    })

    it('are told as an error when the upload fails 10 minutes after the run, and acknowledged (T-H1-5)', async () => {
      const h = await setup([scheduled('slack', FENCE, { timestamp: old() })])
      providers.slack.uploadV2.mockRejectedValue(slackRefusal())
      await h.poll()

      expect(slackPosts()).toEqual([runErrorText(true)])
      expect(h.acknowledged()).toEqual(['result-1'])
    })

    it('are not acknowledged when the error text fails as well', async () => {
      const h = await setup([scheduled('slack', FENCE, { timestamp: old() })])
      providers.slack.uploadV2.mockRejectedValue(slackRefusal())
      providers.slack.postMessage.mockRejectedValue(slackRefusal())
      await h.poll()

      expect(providers.slack.uploadV2).toHaveBeenCalledTimes(1)
      // Witness: the error text was tried.
      expect(slackPosts()).toEqual([runErrorText(true)])
      expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()
    })
  })
})

describe('a Slack result whose job was stored without its channel', () => {
  /** Polls once with two Slack apps; the second one's channel lists `C0LISTED`. */
  async function deliverFrom(channelId: string) {
    const channels = [
      adapterTestChannel('slack', 'app-a'),
      adapterTestChannel('slack', 'app-b', {
        spec: { slack: [{ channelId: 'C0LISTED', workspaceId: 'T123', userIds: ['U1'] }] },
      }),
    ]
    const result = scheduled('slack', 'All good.')
    const rpc = {
      getBaseUrl: () => 'http://mcp-host.test',
      getCronResults: vi.fn(async () => [{ ...result, origin: { ...result.origin, channelId } }]),
      acknowledgeCronResult: vi.fn(async () => undefined),
    }
    const reader = new ChannelReader({
      rpcClient: rpc as never,
      notificationDeliveryClient: null,
      channels,
    })
    await reader.initializeAdapters(channelCredentials(channels))
    await (reader as unknown as { pollCronResults(): Promise<void> }).pollCronResults()
    expect(rpc.acknowledgeCronResult).toHaveBeenCalledTimes(1)
    expect(providers.slack.postMessage.mock.calls.map(call => call[0])).toEqual([
      expect.objectContaining({ channel: channelId, text: 'All good.' }),
    ])
    return providers.slack.postTokens
  }
  const defaultAdapterWarnings = () =>
    warns.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .filter((line: string) => line.includes('using default adapter'))

  it('goes out through the app whose channel lists the conversation', async () => {
    expect(await deliverFrom('C0LISTED')).toEqual(['fixture-slack-bot-token-app-b'])
    expect(defaultAdapterWarnings()).toEqual([])
  })

  it('goes out through the default app, with a warning, when no channel lists it', async () => {
    expect(await deliverFrom('C0UNLISTED')).toEqual(['fixture-slack-bot-token-app-a'])
    expect(defaultAdapterWarnings()).toEqual([
      '[Main] No slack adapter key for runtime channel C0UNLISTED; using default adapter',
    ])
  })
})

describe('what counts as posted', () => {
  it.each(['teams', 'telegram'] as const)(
    'a %s result is acknowledged after a send that returned',
    async medium => {
      const h = await setup([scheduled(medium, 'All good.')])
      await h.poll()

      expect(medium === 'teams' ? teamsPosts : telegramPosts()).toEqual(['All good.'])
      expect(h.sendMessage).toHaveBeenCalledTimes(1)
      expect(h.acknowledged()).toEqual(['result-1'])
    }
  )

  it.each(['teams', 'telegram'] as const)(
    'a %s result is not acknowledged after a send that threw',
    async medium => {
      const h = await setup([scheduled(medium, 'All good.', { attachments: [PHOTO] })])
      teamsRefuses = () => true
      providers.telegram.sendMessage.mockRejectedValue(new Error('telegram refused'))
      await h.poll()

      // The text was tried, and no attachment goes out without it.
      expect(medium === 'teams' ? teamsPosts : telegramPosts()).toEqual(['All good.'])
      expect(h.sendMessage).toHaveBeenCalledTimes(1)
      expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()
      expect(logged('cron_result_deliver_failed')).toMatchObject([{ cronResultId: 'result-1' }])
    }
  )

  it('a Telegram result sent without a running bot is not acknowledged', async () => {
    const h = await setup([scheduled('telegram', 'All good.')], new TelegramAdapter())
    await h.poll()

    expect(h.sendMessage).toHaveBeenCalledWith(
      CHANNEL.telegram,
      'All good.',
      undefined,
      undefined,
      { runId: 'result-1' }
    )
    expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()
  })

  it('a long Telegram result with one failed part is not acknowledged', async () => {
    const h = await setup([scheduled('telegram', 'word '.repeat(1_200))])
    providers.telegram.sendMessage
      .mockResolvedValueOnce({ message_id: 1 })
      .mockRejectedValueOnce(new Error('telegram refused'))
    await h.poll()

    expect(telegramPosts()).toHaveLength(2)
    expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()
  })

  it('an email result makes its one call, sends nothing and is acknowledged', async () => {
    const h = await setup([scheduled('email', 'All good.', { attachments: [DOCUMENT] })])
    await h.poll()

    expect(h.sendMessage.mock.calls).toEqual([[CHANNEL.email, 'All good.', undefined, [DOCUMENT]]])
    await expect(h.sendMessage.mock.results[0]!.value).resolves.toBeUndefined()
    expect(h.acknowledged()).toEqual(['result-1'])
  })
})

// P03: the reader reads its scheduled results through the real RPCClient over
// a mocked fetch. A failed read is logged and the poll returns; the next good
// read delivers.
describe('a failed read of the scheduled results', () => {
  it('is logged once per poll with no post and no acknowledge, and the next good read delivers (T-P03-3)', async () => {
    const h = await setup([scheduled('slack', 'All good.')])
    let reads = 0
    const cronFetch = vi.fn(async (url: unknown): Promise<Response> => {
      expect(String(url)).toBe('http://mcp-host.test/v1/runtime/cron/results')
      reads += 1
      if (reads === 1) return Response.json({ error: 'unavailable' }, { status: 503 })
      if (reads === 2) throw new Error('connect ECONNREFUSED')
      return Response.json({ results: [scheduled('slack', 'All good.')] })
    })
    vi.stubGlobal('fetch', cronFetch)
    const client = new RPCClient('http://mcp-host.test')
    h.rpc.getCronResults.mockImplementation(async () => (await client.getCronResults()) as never)

    await h.poll()
    // Witness: poll 1 read the results.
    expect(cronFetch).toHaveBeenCalledTimes(1)
    expect(logged('cron_poll_failed')).toMatchObject([
      { message: 'cron results read failed: HTTP 503' },
    ])
    expect(slackPosts()).toEqual([])
    expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()

    await h.poll()
    // Witness: poll 2 read the results.
    expect(cronFetch).toHaveBeenCalledTimes(2)
    expect(logged('cron_poll_failed')).toMatchObject([
      { message: 'cron results read failed: HTTP 503' },
      { message: 'connect ECONNREFUSED' },
    ])
    expect(slackPosts()).toEqual([])
    expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()

    await h.poll()
    expect(cronFetch).toHaveBeenCalledTimes(3)
    expect(slackPosts()).toEqual(['All good.'])
    expect(h.acknowledged()).toEqual(['result-1'])
    expect(h.rpc.acknowledgeCronResult).toHaveBeenCalledTimes(1)
    expect(logged('cron_poll_failed')).toHaveLength(2)
  })
})

describe('one failed result', () => {
  it.each(['slack', 'teams', 'telegram'] as const)(
    'does not stop the %s results behind it',
    async medium => {
      const h = await setup([
        scheduled(medium, 'first', { id: 'refused' }),
        scheduled(medium, 'second', { id: 'behind' }),
      ])
      teamsRefuses = text => text === 'first'
      // One refusal: a result under 10 minutes old gets no error text (R1-H1).
      providers.slack.postMessage.mockRejectedValueOnce(slackRefusal())
      providers.telegram.sendMessage.mockRejectedValueOnce(new Error('telegram refused'))
      await h.poll()

      const posts = { slack: slackPosts(), teams: teamsPosts, telegram: telegramPosts() }[medium]
      expect(posts[0]).toBe('first')
      expect(posts.at(-1)).toBe('second')
      expect(h.acknowledged()).toEqual(['behind'])
      expect(logged('cron_result_deliver_failed')).toMatchObject([{ cronResultId: 'refused' }])
    }
  )
})

describe('Teams attachments', () => {
  it('follow the text as messages of their own, with no blank message', async () => {
    const h = await setup([scheduled('teams', 'All good.', { attachments: [DOCUMENT] })])
    await h.poll()

    expect(teamsPosts).toEqual(['All good.', expect.stringContaining('result.txt')])
    expect(h.acknowledged()).toEqual(['result-1'])
  })

  it('that fail are told once, and the text is not posted again', async () => {
    const h = await setup([scheduled('teams', 'All good.', { attachments: [DOCUMENT] })])
    teamsRefuses = text => text.includes('result.txt')
    await h.poll()

    expect(teamsPosts).toEqual([
      'All good.',
      expect.stringContaining('result.txt'),
      ATTACHMENTS_FAILED,
    ])
    expect(logged('attachment_delivery_failed')).toMatchObject([{ cronResultId: 'result-1' }])
    expect(h.acknowledged()).toEqual(['result-1'])
  })

  it('whose notice fails too are logged, and the result is acknowledged', async () => {
    const h = await setup([scheduled('teams', 'All good.', { attachments: [DOCUMENT] })])
    teamsRefuses = text => text !== 'All good.'
    await h.poll()

    expect(teamsPosts.at(-1)).toBe(ATTACHMENTS_FAILED)
    expect(logged('attachment_failure_notice_failed')).toMatchObject([{ cronResultId: 'result-1' }])
    expect(h.acknowledged()).toEqual(['result-1'])
  })

  // R1-L4: a result with no text posts no blank message on Teams.
  it('of a result with no text go out with no blank message before them (T-L4-1)', async () => {
    const h = await setup([scheduled('teams', '', { attachments: [DOCUMENT] })])
    await h.poll()

    expect(teamsPosts).toEqual([expect.stringContaining('result.txt')])
    expect(h.acknowledged()).toEqual(['result-1'])
  })

  it('are absent and nothing is posted for a result with no text and none (T-L4-2)', async () => {
    const h = await setup([scheduled('teams', '')])
    await h.poll()

    // Witness: the poll read the result.
    expect(h.rpc.getCronResults).toHaveBeenCalledTimes(1)
    expect(teamsPosts).toEqual([])
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.acknowledged()).toEqual(['result-1'])
  })

  it('of a result with no text, refused with their notice, leave the result unacknowledged (T-L4-3)', async () => {
    const h = await setup([scheduled('teams', '', { attachments: [DOCUMENT] })])
    teamsRefuses = () => true
    await h.poll()

    // Witness: the attachment and then the notice were tried, with no blank before them.
    expect(teamsPosts).toEqual([expect.stringContaining('result.txt'), ATTACHMENTS_FAILED])
    expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()
    expect(logged('cron_result_deliver_failed')).toHaveLength(1)
    expect(logged('attachment_failure_notice_failed')).toHaveLength(1)
  })

  it('of a result with no text that fail while their notice is posted are acknowledged once (T-L4-5)', async () => {
    const h = await setup([scheduled('teams', '', { attachments: [DOCUMENT] })])
    teamsRefuses = text => text.includes('result.txt')
    await h.poll()

    // Witness: the attachment was tried and failed, then the notice was posted, with no blank before them.
    expect(teamsPosts).toEqual([expect.stringContaining('result.txt'), ATTACHMENTS_FAILED])
    expect(logged('attachment_delivery_failed')).toMatchObject([{ cronResultId: 'result-1' }])
    expect(logged('attachment_failure_notice_failed')).toEqual([])
    expect(h.acknowledged()).toEqual(['result-1'])
  })
})

describe('Telegram attachments', () => {
  // R1-L4: the Teams guard does not reach Telegram, which keeps its text call.
  it('of a result with no text keep the text call, which posts nothing (T-L4-4)', async () => {
    const h = await setup([scheduled('telegram', '', { attachments: [PHOTO] })])
    await h.poll()

    expect(h.sendMessage.mock.calls.map(call => call.slice(1))).toEqual([
      ['', undefined, undefined, { runId: 'result-1' }],
      ['', undefined, [PHOTO], { runId: 'result-1' }],
    ])
    expect(telegramPosts()).toEqual([])
    expect(h.acknowledged()).toEqual(['result-1'])
  })

  it('of a result with no text are not sent without a running bot (T-L4-4)', async () => {
    const h = await setup(
      [scheduled('telegram', '', { attachments: [PHOTO] })],
      new TelegramAdapter()
    )
    await h.poll()

    // Witness: the text call was made and threw.
    expect(h.sendMessage).toHaveBeenCalledTimes(1)
    expect(h.sendMessage.mock.calls[0]![1]).toBe('')
    expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()
  })

  it('follow the text, which is a message of its own and no caption', async () => {
    const h = await setup([scheduled('telegram', 'All good.', { attachments: [PHOTO] })])
    await h.poll()

    expect(telegramPosts()).toEqual(['All good.'])
    expect(providers.telegram.sendPhoto).toHaveBeenCalledTimes(1)
    expect((providers.telegram.sendPhoto.mock.calls[0]![2] as { caption?: string }).caption).toBe(
      undefined
    )
    expect(providers.telegram.sendMessage.mock.invocationCallOrder[0]!).toBeLessThan(
      providers.telegram.sendPhoto.mock.invocationCallOrder[0]!
    )
    expect(h.sendMessage.mock.calls.map(call => call[4])).toEqual([
      { runId: 'result-1' },
      { runId: 'result-1' },
    ])
    expect(h.acknowledged()).toEqual(['result-1'])
  })

  it('a failed photo is told once and the result is acknowledged', async () => {
    const second = { ...PHOTO, id: 'photo-2', filename: 'two.jpg' }
    const h = await setup([scheduled('telegram', 'All good.', { attachments: [PHOTO, second] })])
    providers.telegram.sendPhoto
      .mockResolvedValueOnce({ message_id: 7 })
      .mockRejectedValueOnce(new Error('photo refused'))
    await h.poll()

    expect(providers.telegram.sendPhoto).toHaveBeenCalledTimes(2)
    expect(telegramPosts()).toEqual(['All good.', ATTACHMENTS_FAILED])
    expect(logged('attachment_delivery_failed')).toMatchObject([{ cronResultId: 'result-1' }])
    expect(h.acknowledged()).toEqual(['result-1'])
  })

  it('a failed document is told once by the adapter and nothing is added', async () => {
    const h = await setup([scheduled('telegram', 'All good.', { attachments: [DOCUMENT] })])
    providers.telegram.sendDocument.mockRejectedValue(new Error('document refused'))
    await h.poll()

    expect(providers.telegram.sendDocument).toHaveBeenCalledTimes(1)
    expect(telegramPosts()).toEqual([
      'All good.',
      'Generated document attachments could not be delivered.',
    ])
    expect(h.sendMessage).toHaveBeenCalledTimes(2)
    expect(logged('attachment_delivery_failed')).toEqual([])
    expect(h.acknowledged()).toEqual(['result-1'])
  })
})

describe('spacing of the attempts', () => {
  async function refusedOnce() {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-16T04:43:00.000Z'))
    const h = await setup([scheduled('teams', 'All good.')])
    teamsRefuses = () => true
    await h.poll()
    expect(teamsPosts).toHaveLength(1)
    return h
  }

  it('waits 60 s after the last attempt, and a skipped poll does not move that time', async () => {
    const h = await refusedOnce()
    for (let elapsed = POLL; elapsed < MINUTE; elapsed += POLL) {
      vi.advanceTimersByTime(POLL)
      await h.poll()
    }
    vi.advanceTimersByTime(POLL - 1)
    await h.poll()
    expect(h.rpc.getCronResults).toHaveBeenCalledTimes(31)
    expect(teamsPosts).toHaveLength(1)

    vi.advanceTimersByTime(1)
    await h.poll()
    expect(teamsPosts).toHaveLength(2)
  })

  it('tries a result that cannot be posted once a minute while mcp-host keeps it', async () => {
    const h = await refusedOnce()
    for (let elapsed = POLL; elapsed < 30 * MINUTE; elapsed += POLL) {
      vi.advanceTimersByTime(POLL)
      await h.poll()
      h.sweep()
    }
    expect(teamsPosts).toHaveLength(30)
    expect(h.rpc.acknowledgeCronResult).not.toHaveBeenCalled()
  })

  it('an empty poll answer keeps the time of the last attempt', async () => {
    const h = await refusedOnce()
    h.rpc.getCronResults.mockResolvedValueOnce([])
    vi.advanceTimersByTime(POLL)
    await h.poll()
    h.sweep()
    vi.advanceTimersByTime(POLL)
    await h.poll()

    expect(h.rpc.getCronResults).toHaveBeenCalledTimes(3)
    expect(teamsPosts).toHaveLength(1)
    expect(h.attempts.has('result-1')).toBe(true)
  })

  it.each(['slack', 'teams', 'telegram', 'email'] as const)(
    'a failed acknowledge is retried a minute later and the %s result is not posted again',
    async medium => {
      const h = await setup([scheduled(medium, 'All good.')])
      vi.useFakeTimers()
      const posts = (): string[] =>
        ({
          slack: slackPosts(),
          teams: teamsPosts,
          telegram: telegramPosts(),
          email: h.sendMessage.mock.calls.map(call => String(call[1])),
        })[medium]
      h.rpc.acknowledgeCronResult.mockRejectedValueOnce(new Error('acknowledge failed'))
      await h.poll()
      expect(posts()).toEqual(['All good.'])
      // R1-L11: a failed acknowledge has its own code; the read did not fail.
      expect(logged('cron_result_ack_failed')).toMatchObject([{ cronResultId: 'result-1' }])
      expect(logged('cron_poll_failed')).toEqual([])

      vi.advanceTimersByTime(POLL)
      await h.poll()
      // Witness: the poll read the results and skipped the result inside the minute.
      expect(h.rpc.getCronResults).toHaveBeenCalledTimes(2)
      expect(h.rpc.acknowledgeCronResult).toHaveBeenCalledTimes(1)
      expect(posts()).toHaveLength(1)
      expect(h.attempts.has('result-1')).toBe(true)

      vi.advanceTimersByTime(MINUTE)
      await h.poll()
      // Witness: the poll read the results and acknowledged the result again.
      expect(h.rpc.getCronResults).toHaveBeenCalledTimes(3)
      expect(h.rpc.acknowledgeCronResult).toHaveBeenCalledTimes(2)
      expect(h.acknowledged()).toEqual(['result-1', 'result-1'])
      expect(posts()).toHaveLength(1)
      expect(h.attempts.size).toBe(0)
    }
  )

  it('a posted result whose adapter is gone is still acknowledged', async () => {
    const h = await setup([scheduled('teams', 'All good.')])
    vi.useFakeTimers()
    h.rpc.acknowledgeCronResult.mockRejectedValueOnce(new Error('acknowledge failed'))
    await h.poll()
    expect(teamsPosts).toEqual(['All good.'])
    h.adapters.clear()

    vi.advanceTimersByTime(MINUTE)
    await h.poll()
    // Witness: the poll read the results and acknowledged the result again.
    expect(h.rpc.getCronResults).toHaveBeenCalledTimes(2)
    expect(h.rpc.acknowledgeCronResult).toHaveBeenCalledTimes(2)
    expect(
      warns.mock.calls
        .map((call: unknown[]) => String(call[0]))
        .filter((line: string) => line.includes('No adapter for teams'))
    ).toEqual([])
    expect(teamsPosts).toHaveLength(1)
    expect(h.attempts.size).toBe(0)
  })

  it('the sweep deletes an entry older than 30 minutes and no younger one', async () => {
    const h = await refusedOnce()
    vi.advanceTimersByTime(30 * MINUTE)
    h.sweep()
    expect(h.attempts.has('result-1')).toBe(true)
    vi.advanceTimersByTime(1)
    h.sweep()
    expect(h.attempts.size).toBe(0)
  })
})
