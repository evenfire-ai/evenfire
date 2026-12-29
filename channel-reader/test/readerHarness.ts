import { expect, vi } from 'vitest'
import { noSlackNames } from '../src/__tests__/fixtures/noSlackNames'
import { config } from '../src/config'
import { CredentialsResolver } from '../src/credentials'
import type { ChannelReader } from '../src/main'
import type { SlackNameLookup } from '../src/slackNames'
import type { CommunicationChannelCRD, Message } from '../src/types'

/**
 * Harness for ChannelReader scenarios in production mode. A test file that
 * uses it mocks `../src/k8sClient` with `fakeWatcherModule` and
 * `../src/channels` with `fakeChannelsModule`, so the reader runs its real
 * start/restart/poll code against:
 * - a CommunicationChannel watcher whose view the test sets and whose change
 *   callback the test fires;
 * - a real CredentialsResolver on a fake core API whose Secret reads answer
 *   per Secret name (granted, 403, 404, 500 or 401) and can be held;
 * - fake adapters that record connect, disconnect, fetch and send calls.
 */

export type SecretAnswer = 'granted' | 403 | 404 | 500 | 401

export const state = {
  view: [] as CommunicationChannelCRD[],
  onChange: undefined as undefined | ((channels: CommunicationChannelCRD[]) => void),
  secrets: new Map<string, SecretAnswer>(),
  /** Times the credentials of a Secret were replaced; absent counts as 0. */
  credentialVersions: new Map<string, number>(),
  /** Secret name -> promise a read of that Secret waits on before answering. */
  heldSecrets: new Map<string, Promise<void>>(),
  errorsBySecret: new Map<string, Error>(),
  adapters: [] as FakeAdapter[],
  /** Connect calls left to reject, by Telegram bot token. */
  connectFailures: new Map<string, number>(),
  /** Messages a Telegram adapter returns once per chat id. */
  pendingMessages: new Map<string, Message[]>(),
  events: [] as string[],
  /**
   * When set, every Secret read and adapter connect settles only when this
   * function's returned promise does (a fast-check scheduler in the model test).
   */
  schedule: undefined as undefined | (<T>(task: Promise<T>, label: string) => Promise<T>),
  /**
   * Every Secret read with the answer it got, the Telegram token a granted one
   * returned and its time (Date.now()), in call order.
   */
  readLog: [] as Array<{
    secret: string
    answer: SecretAnswer | undefined
    token: string
    at: number
  }>,
  /** Every adapter connect with its Telegram token and outcome, in call order. */
  connectLog: [] as Array<{ token: string; ok: boolean }>,
  /** A copy of the view each `listChannels` or `getChannels` call returned. */
  viewReads: [] as CommunicationChannelCRD[][],
  /** Calls of the reader's watch callback. */
  fires: 0,
}

function scheduled<T>(task: () => Promise<T>, label: string): Promise<T> {
  if (!state.schedule) return task()
  // The scheduler holds the outcome, not the raw promise, so a rejection
  // waiting for its turn is not reported as unhandled; it is rethrown when the
  // scheduler releases it.
  const outcome = task().then(
    value => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  )
  return state.schedule(outcome, label).then(settled => {
    if (settled.ok) return settled.value
    throw settled.error
  })
}

export type FakeAdapter = {
  channelType: 'telegram' | 'email' | 'slack' | 'teams'
  credentials?: Record<string, unknown>
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  /** As SlackAdapter and TeamsAdapter: true from a connect that succeeded on. */
  canDeliver: () => boolean
  /** The client fails without a disconnect of the reader, as a stopped poll does. */
  loseClient: () => void
  /** The chats `fetchMessages` was called for and `dropChats` did not forget. */
  chats: Set<string>
  /** Telegram only. */
  dropChats: ReturnType<typeof vi.fn>
  /** Slack only. */
  lookUpNames?: SlackNameLookup
  fetchMessages: ReturnType<typeof vi.fn>
  sendMessage: ReturnType<typeof vi.fn>
  editMessage: ReturnType<typeof vi.fn>
}

function fakeAdapter(channelType: FakeAdapter['channelType']): FakeAdapter {
  let connected = false
  const adapter: FakeAdapter = {
    channelType,
    canDeliver: () => connected,
    loseClient: () => {
      connected = false
    },
    chats: new Set<string>(),
    dropChats: vi.fn((chatIds: Iterable<string>) => {
      for (const chatId of chatIds) adapter.chats.delete(chatId)
    }),
    connect: vi.fn((credentials: Record<string, unknown>) =>
      scheduled(async () => {
        adapter.credentials = credentials
        const token = String(credentials.telegramBotToken ?? channelType)
        const failures = state.connectFailures.get(token) ?? 0
        state.connectLog.push({ token, ok: failures === 0 })
        if (failures > 0) {
          state.connectFailures.set(token, failures - 1)
          throw new Error('fixture connect failure')
        }
        connected = true
      }, `connect:${channelType}`)
    ),
    disconnect: vi.fn(async () => {
      connected = false
      state.events.push(
        `disconnect:${String(adapter.credentials?.telegramBotToken ?? channelType)}`
      )
    }),
    lookUpNames: channelType === 'slack' ? noSlackNames : undefined,
    fetchMessages: vi.fn(async (channelId: string) => {
      adapter.chats.add(channelId)
      const messages = state.pendingMessages.get(channelId) ?? []
      state.pendingMessages.delete(channelId)
      return messages
    }),
    // The Slack context read (PR11) of a mention finds an empty conversation.
    readHistory: vi.fn(async () => []),
    readThread: vi.fn(async () => undefined),
    sendMessage: vi.fn(async () => 'fixture-sent-message'),
    editMessage: vi.fn(async () => undefined),
  }
  state.adapters.push(adapter)
  return adapter
}

export function fakeChannelsModule() {
  const factory = (channelType: FakeAdapter['channelType']) =>
    vi.fn().mockImplementation(function () {
      return fakeAdapter(channelType)
    })
  // The reader recognizes a Telegram adapter by its class before it drops chats.
  const TelegramAdapter: ReturnType<typeof vi.fn> = vi.fn().mockImplementation(function () {
    return Object.setPrototypeOf(fakeAdapter('telegram'), TelegramAdapter.prototype)
  })
  return {
    TelegramAdapter,
    EmailAdapter: factory('email'),
    SlackAdapter: factory('slack'),
    TeamsAdapter: factory('teams'),
  }
}

export function fakeWatcherModule() {
  return {
    CommunicationChannelWatcher: vi.fn().mockImplementation(function () {
      return {
        onChange: (callback: (channels: CommunicationChannelCRD[]) => void) => {
          state.onChange = callback
        },
        listChannels: async () => readView(),
        startWatch: async () => undefined,
        getChannels: () => readView(),
        resyncChannels: async () => undefined,
        stopWatch: () => undefined,
      }
    }),
  }
}

function readView(): CommunicationChannelCRD[] {
  state.viewReads.push(JSON.parse(JSON.stringify(state.view)) as CommunicationChannelCRD[])
  return [...state.view]
}

export const readNamespacedSecret = vi.fn(({ name }: { name: string; namespace: string }) =>
  scheduled(() => answerSecretRead(name), `secret:${name}`)
)

async function answerSecretRead(name: string) {
  const held = state.heldSecrets.get(name)
  if (held) await held
  const answer = state.secrets.get(name)
  const token = tokenOf(name)
  state.readLog.push({ secret: name, answer, token, at: Date.now() })
  if (answer === 'granted') {
    const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64')
    return {
      data: {
        'telegram-bot-token': encode(token),
        'slack-bot-token': encode(`fixture-slack-token-${name}`),
        'teams-app-password': encode(`fixture-teams-password-${name}`),
        'email-username': encode(`fixture-email-user-${name}`),
        'email-password': encode(`fixture-email-password-${name}`),
      },
    }
  }
  if (answer === undefined) throw new Error(`fixture Secret ${name} has no answer`)
  const err = Object.assign(new Error(`fixture Secret read answered ${answer}`), { code: answer })
  state.errorsBySecret.set(name, err)
  throw err
}

/** The only credentials Secret the reader reads for the channel `name`. */
export function ownSecret(name: string): string {
  return `cc-${name}-credentials`
}

/** Telegram token the fake API returns for a granted Secret. */
export function tokenOf(secret: string): string {
  const version = state.credentialVersions.get(secret) ?? 0
  return `fixture-telegram-token-${secret}${version > 0 ? `-v${version}` : ''}`
}

export function resetState(): void {
  state.view = []
  state.onChange = undefined
  state.secrets.clear()
  state.credentialVersions.clear()
  state.heldSecrets.clear()
  state.errorsBySecret.clear()
  state.adapters.length = 0
  state.connectFailures.clear()
  state.pendingMessages.clear()
  state.events.length = 0
  state.schedule = undefined
  state.readLog.length = 0
  state.connectLog.length = 0
  state.viewReads.length = 0
  state.fires = 0
  readNamespacedSecret.mockClear()
}

/** A Telegram CommunicationChannel with one chat, naming `secret` when given. */
export function telegramChannel(
  name: string,
  secret: string | undefined,
  options: { chatType?: 'private' | 'group'; userIds?: string[] } = {}
): CommunicationChannelCRD {
  return {
    name,
    namespace: 'channels',
    spec: {
      hostRef: 'test-host',
      ...(secret ? { credentialsSecretRef: { name: secret } } : {}),
      telegram: [
        {
          channelId: `chat-${name}`,
          chatType: options.chatType ?? 'private',
          userIds: options.userIds ?? ['111'],
        },
      ],
    },
  }
}

/** A polled Telegram message of `channel`'s chat, as the Telegram adapter stamps it. */
export function telegramMessage(channel: CommunicationChannelCRD, id: string): Message {
  const chat = `chat-${channel.name}`
  return {
    channelType: 'telegram',
    channelId: chat,
    sender: '111',
    content: `message ${id}`,
    timestamp: new Date('2026-12-01T00:00:00.000Z'),
    messageId: id,
    providerIdentity: {
      medium: 'telegram',
      providerUserId: '111',
      providerChannelId: chat,
      providerEventId: `telegram:${chat}:${id}`,
      providerTarget: {
        hostRef: channel.spec.hostRef,
        communicationChannelNamespace: channel.namespace,
        communicationChannelName: channel.name,
      },
    },
  }
}

/** Sets the watcher's view and fires its change callback. */
export function fireWatch(view: CommunicationChannelCRD[]): void {
  state.view = view
  if (!state.onChange) throw new Error('the reader registered no watch callback')
  state.fires += 1
  state.onChange([...view])
}

export function secretReads(secret: string): number {
  return readNamespacedSecret.mock.calls.filter(([params]) => params.name === secret).length
}

export function makeRpc(overrides: Record<string, unknown> = {}) {
  return {
    healthCheck: vi.fn(async () => true),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    authorizeProviderMessage: vi.fn(async () => ({ authorized: true })),
    sendMessage: vi.fn(async () => ({
      success: true,
      status: 'completed' as const,
      response: 'fixture reply',
    })),
    getTaskResult: vi.fn(async () => ({ success: true, status: 'completed' as const })),
    sendApproval: vi.fn(async () => ({ success: true })),
    sendDenial: vi.fn(async () => ({ success: true })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => null),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    confirmTelegramChallenge: vi.fn(async () => ({ ok: true as const, accountId: 'a1' })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
    ...overrides,
  }
}

type ReaderInternals = {
  running: boolean
  needsRestart: boolean
  channels: CommunicationChannelCRD[]
  adapters: Map<string, FakeAdapter>
  conversationQueues: Map<string, unknown>
}

export function internals(reader: ChannelReader): ReaderInternals {
  return reader as unknown as ReaderInternals
}

export function channelNames(reader: ChannelReader): string[] {
  return internals(reader).channels.map(channel => channel.name)
}

/** The adapter currently stored for `channel`'s Telegram key. */
export function telegramAdapterOf(reader: ChannelReader, name: string): FakeAdapter | undefined {
  return internals(reader).adapters.get(`telegram:channels/${name}`)
}

export function connectCalls(): number {
  return state.adapters.reduce((sum, adapter) => sum + adapter.connect.mock.calls.length, 0)
}

export function disconnectCalls(): number {
  return state.adapters.reduce((sum, adapter) => sum + adapter.disconnect.mock.calls.length, 0)
}

/** JSON log lines `channel_credentials_denied` written to console.error. */
export function denialLogs(error: {
  mock: { calls: unknown[][] }
}): Array<Record<string, unknown>> {
  return error.mock.calls
    .map(([line]) => String(line))
    .filter(line => line.includes('"channel_credentials_denied"'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

export type RestartOutcome = { ok: true } | { ok: false; error: unknown }

/**
 * Drives the reader's real polling loop. `start` runs its first pass and the
 * first loop iteration, then parks in `sleep`; each `cycle` lets one more
 * iteration run (restart when needed, then the poll). Restart outcomes are
 * recorded, since the loop logs a failed restart and carries on.
 *
 * `Date` is faked: it stands still while an iteration runs and moves by the
 * loop's own sleep time when the next one starts. The test file restores the
 * real clock after each test.
 */
export function loopDriver(reader: ChannelReader) {
  vi.useFakeTimers({ toFake: ['Date'] })
  let resume: (() => void) | undefined
  let sleeps = 0
  const sleepWaiters: Array<() => void> = []
  const outcomes: RestartOutcome[] = []
  let started: Promise<void> | undefined

  const originalRestart = reader.restart.bind(reader)
  reader.restart = async () => {
    try {
      await originalRestart()
      outcomes.push({ ok: true })
    } catch (error) {
      outcomes.push({ ok: false, error })
      throw error
    }
  }
  ;(reader as unknown as { sleepImpl: (ms: number) => Promise<void> }).sleepImpl = ms =>
    new Promise<void>(resolve => {
      resume = () => {
        vi.setSystemTime(Date.now() + ms)
        resolve()
      }
      sleeps += 1
      for (const waiter of sleepWaiters.splice(0)) waiter()
    })

  async function untilSleep(count: number): Promise<void> {
    while (sleeps < count) {
      const parked = new Promise<void>(resolve => sleepWaiters.push(resolve))
      await Promise.race([
        parked,
        started!.then(() => {
          throw new Error('the reader loop ended')
        }),
      ])
    }
  }

  return {
    outcomes,
    /** Starts the reader; resolves once the first loop iteration parked. */
    async start(): Promise<void> {
      started = reader.start()
      await untilSleep(1)
    },
    /** Runs one more loop iteration. */
    async cycle(): Promise<void> {
      const target = sleeps + 1
      const wake = resume
      resume = undefined
      if (!wake) throw new Error('the loop is not parked')
      wake()
      await untilSleep(target)
    },
    /** Lets one more iteration start without waiting for it. */
    release(): void {
      const wake = resume
      resume = undefined
      if (!wake) throw new Error('the loop is not parked')
      wake()
    },
    untilSleep,
    get sleeps() {
      return sleeps
    },
    async end(): Promise<void> {
      internals(reader).running = false
      resume?.()
      await started
    },
  }
}

/** Production mode without a handoff server, restored by `restoreConfig`. */
export function useProductionConfig(): () => void {
  const saved = {
    devMode: config.devMode,
    namespace: config.namespace,
    channelReaderHandoffToken: config.channelReaderHandoffToken,
  }
  config.devMode = false
  config.namespace = 'channels'
  config.channelReaderHandoffToken = ''
  return () => {
    config.devMode = saved.devMode
    config.namespace = saved.namespace
    config.channelReaderHandoffToken = saved.channelReaderHandoffToken
  }
}

export function makeResolver(): CredentialsResolver {
  return new CredentialsResolver(
    { readNamespacedSecret } as unknown as ConstructorParameters<typeof CredentialsResolver>[0],
    'channels'
  )
}

export function expectDenialNamed(
  logs: Array<Record<string, unknown>>,
  channel: string,
  secret: string
): void {
  expect(logs).toContainEqual(
    expect.objectContaining({ communicationChannel: `channels/${channel}`, secret })
  )
}

/** Resolves credentials for `channels` through the reader's own preparation step. */
export async function prepare(
  reader: ChannelReader,
  channels: CommunicationChannelCRD[]
): Promise<Map<string, unknown>> {
  const prepared = await (
    reader as unknown as {
      prepareCredentials: (
        view: CommunicationChannelCRD[]
      ) => Promise<{ resolved: Map<string, unknown> }>
    }
  ).prepareCredentials(channels)
  return prepared.resolved
}

/**
 * Builds the reader's watcher and binds `channels` with one direct
 * `initializeAdapters` call, without `start` or `restart`. The watcher's view
 * is `channels`.
 */
export async function bindDirect(
  reader: ChannelReader,
  channels: CommunicationChannelCRD[]
): Promise<void> {
  state.view = [...channels]
  await reader.initialize()
  internals(reader).channels = [...channels]
  await reader.initializeAdapters((await prepare(reader, channels)) as never)
}

/** Waits until `read` returns true, a macrotask at a time, failing after `bound` turns. */
export async function until(read: () => boolean, what: string, bound = 200): Promise<void> {
  for (let turn = 0; turn < bound; turn += 1) {
    if (read()) return
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** Seconds from `from` at which the fake API answered a read of `secret`. */
export function readSeconds(secret: string, from: number): number[] {
  return state.readLog.filter(read => read.secret === secret).map(read => (read.at - from) / 1000)
}

/** A promise the test releases by hand. */
export function gate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void
  const promise = new Promise<void>(resolve => {
    release = resolve
  })
  return { promise, release }
}
