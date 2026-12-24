/**
 * A real ChannelReader over the real Telegram and Teams adapters. Only the
 * provider HTTP calls (`FakeProvider`), the mcp-host client and the progress
 * stream are replaced.
 *
 * A test file mocks both modules with this one, before it imports the reader:
 *
 *   vi.mock('grammy', async () => (await import('../testSupport/providerHarness')).fakeGrammy())
 *   vi.mock('../progressClient', async () =>
 *     (await import('../testSupport/providerHarness')).fakeProgressClient()
 *   )
 */
import { expect, vi } from 'vitest'
import type { TeamsAdapter } from '../channels/teams'
import type { ChannelReader as Reader } from '../main'
import type { NotificationDelivery } from '../notificationDeliveryClient'
import type { ProgressStreamOptions } from '../progressClient'
import type {
  Attachment,
  ChannelAdapter,
  CommunicationChannelCRD,
  Message,
  ProgressStep,
} from '../types'
import { adapterTestChannel, channelCredentials } from './channelAdapterBinding'

export type LongTextMedium = 'telegram' | 'teams'

export const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
export const TEAMS_CHANNEL = '19:long-answers@thread.tacv2'
export const CHANNEL_REF = { namespace: 'channels', name: 'long-answers' }

export interface ProviderCall {
  kind: 'post' | 'edit' | 'photo'
  conversation: string
  /** The message a post answers, or the message an edit changes. */
  message?: string
  text: string
  /** A reply to a deleted message, which the provider refuses. */
  repliesToNothing?: boolean
  /** The values of the buttons, when it has any. */
  buttons?: string[]
  outcome: 'open' | 'accepted' | 'refused'
  /** The id the provider gave it, once accepted. */
  id?: string
}

/** Every call the adapters made to the provider, in the order they made them. */
export class FakeProvider {
  readonly calls: ProviderCall[] = []
  /** The most posts that were waiting for the provider at the same time. */
  maxOpenPosts = 0
  /** Messages that people deleted. */
  readonly deleted = new Set<string>()
  /** Runs before the provider answers a call. A rejection refuses it. */
  answer: (call: ProviderCall) => Promise<void> = async () => undefined
  private ids = 100

  async call(call: Omit<ProviderCall, 'outcome' | 'id'>): Promise<string> {
    const recorded: ProviderCall = { ...call, outcome: 'open' }
    this.calls.push(recorded)
    const open = this.calls.filter(each => each.kind !== 'edit' && each.outcome === 'open')
    this.maxOpenPosts = Math.max(this.maxOpenPosts, open.length)
    try {
      if (recorded.repliesToNothing) throw new Error('message to be replied not found')
      await this.answer(recorded)
    } catch (err) {
      recorded.outcome = 'refused'
      throw err
    }
    recorded.outcome = 'accepted'
    this.ids += 1
    recorded.id = String(this.ids)
    return recorded.id
  }

  posts(): ProviderCall[] {
    return this.calls.filter(call => call.kind === 'post')
  }

  edits(): ProviderCall[] {
    return this.calls.filter(call => call.kind === 'edit')
  }
}

export let provider = new FakeProvider()
export let streams: Array<ProgressStreamOptions & { closed: boolean; steps: ProgressStep[] }> = []

type TelegramOptions = {
  reply_parameters?: { message_id: number; allow_sending_without_reply?: boolean }
  caption?: string
  reply_markup?: { inline_keyboard: Array<Array<{ callback_data: string }>> }
}

function telegramFields(options: TelegramOptions | undefined) {
  const reply = options?.reply_parameters
  const deleted = reply !== undefined && provider.deleted.has(String(reply.message_id))
  const message = deleted ? undefined : reply?.message_id
  const buttons = options?.reply_markup?.inline_keyboard.flat().map(button => button.callback_data)
  return {
    ...(message === undefined ? {} : { message: String(message) }),
    // Telegram refuses a reply to a deleted message unless the call allows it.
    ...(deleted && !reply.allow_sending_without_reply ? { repliesToNothing: true } : {}),
    // An empty keyboard clears the buttons of the edited message.
    ...(buttons?.length ? { buttons } : {}),
  }
}

export function fakeGrammy() {
  const api = {
    sendMessage: async (chat: string, text: string, options?: TelegramOptions) => ({
      message_id: Number(
        await provider.call({
          kind: 'post',
          conversation: String(chat),
          text,
          ...telegramFields(options),
        })
      ),
    }),
    sendPhoto: async (chat: string, _photo: unknown, options?: TelegramOptions) => ({
      message_id: Number(
        await provider.call({
          kind: 'photo',
          conversation: String(chat),
          text: options?.caption ?? '',
          ...telegramFields(options),
        })
      ),
    }),
    editMessageText: async (
      chat: string,
      messageId: number,
      text: string,
      options?: TelegramOptions
    ) => {
      await provider.call({
        kind: 'edit',
        conversation: String(chat),
        text,
        ...telegramFields(options),
        message: String(messageId),
      })
      return true
    },
  }
  return {
    Bot: vi.fn().mockImplementation(function () {
      return {
        on: vi.fn(),
        catch: vi.fn(),
        start: vi.fn((options?: { onStart?: (info: { username: string; id: number }) => void }) => {
          options?.onStart?.({ username: 'fixture_bot', id: 880001 })
          return Promise.resolve()
        }),
        stop: vi.fn(async () => undefined),
        api,
      }
    }),
    InputFile: vi.fn().mockImplementation(function (_data: unknown, filename: string) {
      return { filename }
    }),
  }
}

export function fakeProgressClient() {
  return {
    createProgressStream: (options: ProgressStreamOptions) => {
      const stream = { ...options, closed: false, steps: [] as ProgressStep[] }
      streams.push(stream)
      return {
        close: () => {
          stream.closed = true
        },
        get steps() {
          return stream.steps
        },
      }
    },
  }
}

async function teamsFetch(url: unknown, init?: { method?: string; body?: unknown }) {
  const path = String(url)
  if (!path.startsWith(SERVICE_URL)) {
    return Response.json({ access_token: 'fake-test-token', expires_in: 3600 })
  }
  const [, conversation, message] = /conversations\/([^/]+)\/activities(?:\/(.+))?$/.exec(path)!
  const activity = JSON.parse(String(init?.body)) as {
    text?: string
    summary?: string
    attachments?: Array<{ content?: { actions?: Array<{ data: { action: string } }> } }>
  }
  const actions = activity.attachments?.[0]?.content?.actions
  try {
    const id = await provider.call({
      kind: init?.method === 'PUT' ? 'edit' : 'post',
      conversation: decodeURIComponent(conversation!),
      ...(message ? { message: decodeURIComponent(message) } : {}),
      text: activity.text ?? activity.summary ?? '',
      ...(actions ? { buttons: actions.map(action => action.data.action) } : {}),
    })
    return Response.json({ id })
  } catch {
    return Response.json({ error: { code: 'ServiceError' } }, { status: 500 })
  }
}

export const refuse = (): Promise<never> => Promise.reject(new Error('refused by the provider'))

/** The JSON log lines named `msg` on a spied console method. */
export function logged(
  spy: { mock: { calls: unknown[][] } },
  msg: string
): Array<Record<string, unknown>> {
  return spy.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(line => line.msg === msg)
}

type HostAnswer = Record<string, unknown>

export interface ReaderInternals {
  handleMessageWithProgress(
    message: Message,
    adapter: ChannelAdapter,
    traceContext: unknown
  ): Promise<string>
  deliverProviderWorkflowResult(message: Message, workflowRunId: string): Promise<void>
  pollCronResults(): Promise<void>
  adapterForMessage(message: Message): ChannelAdapter | undefined
  workflowApprovalCoordinator: { pollNotifications(): Promise<void> }
}

export const CHAT: Record<LongTextMedium, string> = {
  telegram: '424242',
  teams: `${TEAMS_CHANNEL};messageid=1764500000001`,
}

/** A message whose replies go to CHAT[medium], under message QUESTION[medium]. */
export const QUESTION: Record<LongTextMedium, string> = { telegram: '7', teams: '1764500000001' }

export function question(medium: LongTextMedium): Message {
  return {
    channelType: medium,
    channelId: CHAT[medium],
    sender: 'user-1',
    content: 'write the report',
    timestamp: new Date('2026-12-01T10:00:00.000Z'),
    messageId: QUESTION[medium],
    ...(medium === 'teams' ? { threadId: QUESTION.teams, replyToMessageId: QUESTION.teams } : {}),
    providerIdentity: {
      medium,
      providerUserId: 'user-1',
      providerChannelId: medium === 'teams' ? TEAMS_CHANNEL : CHAT.telegram,
      ...(medium === 'teams' ? { providerWorkspaceId: 'tenant-1' } : {}),
      providerChannelType: medium === 'teams' ? 'channel' : 'private',
      providerEventId: `${medium}:event-1`,
      providerTarget: {
        hostRef: 'test-host',
        communicationChannelNamespace: CHANNEL_REF.namespace,
        communicationChannelName: CHANNEL_REF.name,
      },
    },
  }
}

/** Starts from a clean provider; call it with fake timers on. */
export async function readerWith(
  ChannelReader: typeof Reader,
  medium: LongTextMedium,
  options: { rpc?: Record<string, unknown>; spec?: Partial<CommunicationChannelCRD['spec']> } = {}
) {
  provider = new FakeProvider()
  streams = []
  vi.stubGlobal('fetch', vi.fn(teamsFetch))
  const channel = adapterTestChannel(medium, CHANNEL_REF.name, {
    namespace: CHANNEL_REF.namespace,
    spec: {
      ...(medium === 'telegram'
        ? { telegram: [{ channelId: CHAT.telegram, chatType: 'private' as const }] }
        : { teams: [{ channelId: TEAMS_CHANNEL, tenantId: 'tenant-1' }] }),
      ...options.spec,
    },
  })
  let tasks = 0
  const host = {
    answer: (_taskId: string): HostAnswer | Promise<HostAnswer> => ({
      success: true,
      status: 'pending',
    }),
  }
  const rpc = {
    getBaseUrl: () => 'http://mcp-host.test',
    sendMessage: vi.fn(
      async (_message: Message): Promise<HostAnswer> => ({
        success: true,
        status: 'pending',
        taskId: `task-${++tasks}`,
      })
    ),
    getTaskResult: vi.fn(async (taskId: string) => host.answer(taskId)),
    getCronResults: vi.fn(async (): Promise<unknown[]> => []),
    acknowledgeCronResult: vi.fn(async (_id: string) => undefined),
    ...options.rpc,
  }
  const notifications = {
    queue: [] as NotificationDelivery[],
    fetchDeliveries: vi.fn(async () => notifications.queue),
    acknowledge: vi.fn(async (id: string) => {
      notifications.queue = notifications.queue.filter(delivery => delivery.id !== id)
    }),
    fail: vi.fn(async () => undefined),
  }
  const reader = new ChannelReader({
    rpcClient: rpc as never,
    notificationDeliveryClient: notifications as never,
    channels: [channel],
  })
  const ready = reader.initializeAdapters(channelCredentials([channel]))
  await vi.advanceTimersByTimeAsync(1_000)
  await ready
  const inside = reader as unknown as ReaderInternals
  const message = question(medium)
  const adapter = inside.adapterForMessage(message)
  if (!adapter) throw new Error(`no ${medium} adapter was bound to the channel`)
  if (medium === 'teams') {
    for (const id of [CHAT.teams, TEAMS_CHANNEL]) {
      ;(adapter as TeamsAdapter).rememberConversation(id, SERVICE_URL)
    }
  }
  return {
    reader,
    inside,
    channel,
    adapter,
    message,
    rpc,
    host,
    notifications,
    /** Start a run for `message`; its status message is `provider.calls[0]`. */
    async startRun() {
      const before = streams.length
      await inside.handleMessageWithProgress(message, adapter, undefined)
      expect(streams).toHaveLength(before + 1)
      return streams[before]!
    },
    scheduled(response: string, attachments?: Attachment[]) {
      return {
        id: 'result-1',
        origin: {
          channelType: medium,
          channelId: CHAT[medium],
          sender: 'user-1',
          providerTarget: message.providerIdentity!.providerTarget,
        },
        response,
        ...(attachments ? { attachments } : {}),
        cronJobId: 'job-1',
        cronJobName: 'Nightly report',
        timestamp: new Date().toISOString(),
      }
    },
  }
}

export const completed = (response: string): HostAnswer => ({
  success: true,
  status: 'completed',
  response,
})
