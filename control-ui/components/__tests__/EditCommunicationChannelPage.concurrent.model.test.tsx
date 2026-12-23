import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import fc from 'fast-check'
import { isDeepStrictEqual } from 'node:util'
import { ToastProvider } from '@components/Toast'
import EditCommunicationChannelPage from '../../app/communication-channels/[name]/edit/page'
import * as api from '../../lib/api'

/**
 * One operator edits a channel on the real page while other people change the
 * same channel. Three parts, which share only plain data:
 *
 * - `ChannelServer` answers the page's requests as the route is specified to: a
 *   save names the settings it started from, the server keeps its own lists of
 *   conversations, and a deletion names one conversation.
 * - `Reference` says what must be true: one list of settings writes, one set of
 *   conversations, and what the operator was shown and typed.
 * - fast-check chooses the commands, and its scheduler chooses when each request
 *   reaches the server, when a save is written, when each answer arrives and when
 *   the change of another person lands.
 */
const navigation = vi.hoisted(() => ({ params: { name: 'model-race' }, push: vi.fn() }))

vi.mock('next/navigation', () => ({
  useParams: () => navigation.params,
  useRouter: () => ({ push: navigation.push }),
}))

vi.mock('@components/AuthGate', () => ({
  AuthGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('@components/DashboardLayout', () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return {
    ...actual,
    apiGet: vi.fn(),
    apiSend: vi.fn(),
    getAgentTeams: vi.fn().mockResolvedValue({ items: [] }),
    getAgentUsers: vi.fn().mockResolvedValue({ items: [] }),
  }
})

const CHANNEL = 'model-race'
const CHANNEL_API = `/api/v1/admin/communication-channels/${CHANNEL}`
const CREDENTIALS_API = `${CHANNEL_API}/credentials`
const SECRET_KEY = 'slack-signing-secret'
const SECRET_INPUT = `#channel-cred-${SECRET_KEY}`
const STATUS_POLL_MS = 10_000

const counts: Record<string, number> = {}
function count(name: string) {
  counts[name] = (counts[name] ?? 0) + 1
}
/** The distinct states of the reference that the commands left behind. */
const states = new Set<string>()

// ---------------------------------------------------------------------------
// Plain data
// ---------------------------------------------------------------------------

type ListProvider = 'telegram' | 'teams'

/** What a person can confirm by code. Two people can confirm one Telegram group. */
const CONVERSATIONS = {
  'group by person 1': { provider: 'telegram', channelId: '-1001', person: 'user-1' },
  'group by person 2': { provider: 'telegram', channelId: '-1001', person: 'user-2' },
  'private chat of person 1': { provider: 'telegram', channelId: '2001', person: 'user-1' },
  'Teams chat of person 1': { provider: 'teams', channelId: 'a:chat-1', person: 'user-1' },
  'Teams chat of person 2': { provider: 'teams', channelId: 'a:chat-2', person: 'user-2' },
} as const satisfies Record<string, { provider: ListProvider; channelId: string; person: string }>
type ConversationId = keyof typeof CONVERSATIONS
const CONVERSATION_IDS = Object.keys(CONVERSATIONS) as ConversationId[]
const TITLES: Record<string, string> = {
  '-1001': 'Operations',
  '2001': 'Direct chat',
  'a:chat-1': 'Alpha',
  'a:chat-2': 'Beta',
}
type Removal = { provider: ListProvider; channelId: string }

const HANDLES = ['@ops_bot', '@alt_bot', '']
const NAMES = ['Ops Bot', 'Alt Bot']

type Refusal = 'settings_base_changed' | 'provider_has_conversations' | 'resource_changed'
/** What the page says for each refusal. */
const REFUSAL_TEXT: Record<Refusal, string> = {
  settings_base_changed:
    "This channel's settings changed while you were editing, so your version of them was not saved. Reload the page and apply your changes again.",
  provider_has_conversations:
    'Someone confirmed a new conversation while you were editing, so the channel was not saved. Reload the page to see it and make your changes again. To turn the provider off, delete that conversation too.',
  resource_changed: 'This channel changed while it was being saved. Save again.',
}
const MAY_BE_INCOMPLETE =
  "The save may not have completed. Reload the page to see the channel's access and who has the agent before saving again."
const REFRESH_FAILED = 'Channel settings were saved, but the authoritative refresh failed.'

/** A change that another person makes to the channel. */
type OtherChange =
  | { by: 'operator'; handle: string }
  | { by: 'operator'; name: string }
  | { by: 'operator'; removes: ConversationId }
  | { by: 'person'; confirms: ConversationId }
  | { by: 'person'; unlinks: ConversationId }
  | { by: 'person'; confirmsSlackIn: string }

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

type Group = { channelId: string; confirmedByUserId: string } & Record<string, unknown>
type Settings = Record<string, unknown>
type Spec = {
  hostRef: string
  access: { mode: string; users: string[]; teams: string[] }
  credentialsSecretRef: { name: string }
  telegramSettings?: Settings
  slackSettings?: Settings
  teamsSettings?: Settings
  email?: unknown[]
  telegram?: Group[]
  teams?: Group[]
  slack?: Group[]
}
type SaveBody = {
  spec: Spec
  accessChange: Record<string, unknown>
  settingsBase?: Pick<Spec, (typeof SETTINGS_BLOCKS)[number]>
  conversationRemoval?: Removal
}
const SETTINGS_BLOCKS = ['telegramSettings', 'slackSettings', 'teamsSettings', 'email'] as const
const LISTS = ['telegram', 'teams', 'slack'] as const

/** An entry as the confirmation of each provider writes it. */
function storedGroup(id: ConversationId): Group {
  const { provider, channelId, person } = CONVERSATIONS[id]
  const common = {
    channelId,
    title: TITLES[channelId],
    confirmedByUserId: person,
    confirmedAt: '2026-12-18T12:00:00.000Z',
  }
  return provider === 'telegram'
    ? { ...common, chatType: channelId.startsWith('-') ? 'group' : 'private' }
    : {
        ...common,
        tenantId: 'tenant-fixture',
        conversationType: 'personal',
        userIds: [`teams-${person}`],
        replyInThreads: true,
      }
}

class ChannelServer {
  version = 1
  constructor(public spec: Spec) {}

  object() {
    return structuredClone({
      metadata: {
        name: CHANNEL,
        namespace: 'channels',
        resourceVersion: String(this.version),
      },
      spec: this.spec,
    })
  }

  write(spec: Spec) {
    // Kubernetes gives an unchanged object no new version.
    if (isDeepStrictEqual(spec, this.spec)) return
    this.spec = spec
    this.version += 1
  }

  /** What the route decides from its one read of the channel. */
  decide(body: SaveBody): { refusal: Refusal } | { spec: Spec; version: number } {
    const { settingsBase, conversationRemoval: removal } = body
    const spec = structuredClone(body.spec)
    if (settingsBase) {
      for (const block of SETTINGS_BLOCKS) {
        if (!isDeepStrictEqual(settingsBase[block], this.spec[block])) {
          return { refusal: 'settings_base_changed' }
        }
      }
      for (const list of LISTS) {
        delete spec[list]
        const stored = this.spec[list]
        if (!stored) continue
        if (removal?.provider !== list) {
          spec[list] = stored
          continue
        }
        const kept = stored.filter(group => group.channelId !== removal.channelId)
        if (kept.length) spec[list] = kept
      }
      if (
        (spec.telegram?.length && !spec.telegramSettings) ||
        (spec.teams?.length && !spec.teamsSettings)
      ) {
        return { refusal: 'provider_has_conversations' }
      }
    }
    return { spec, version: this.version }
  }

  land(change: OtherChange) {
    const spec = structuredClone(this.spec)
    if (change.by === 'operator') this.write(this.savedByAnotherOperator(spec, change))
    else if ('confirmsSlackIn' in change) {
      if (spec.slackSettings!.workspaceId) return
      spec.slackSettings!.workspaceId = change.confirmsSlackIn
      this.write(spec)
    } else if ('confirms' in change) {
      const { provider, channelId, person } = CONVERSATIONS[change.confirms]
      const stored = spec[provider] ?? []
      if (!spec[`${provider}Settings`]) return
      if (stored.some(at => at.channelId === channelId && at.confirmedByUserId === person)) return
      this.write({ ...spec, [provider]: [...stored, storedGroup(change.confirms)] })
    } else {
      const { provider, channelId, person } = CONVERSATIONS[change.unlinks]
      const stored = spec[provider] ?? []
      const kept = stored.filter(
        group => group.channelId !== channelId || group.confirmedByUserId !== person
      )
      if (kept.length < stored.length) this.write({ ...spec, [provider]: kept })
    }
  }

  /** Another operator uses the same page on a channel loaded a moment ago. */
  private savedByAnotherOperator(spec: Spec, change: OtherChange): Spec {
    if ('removes' in change) {
      const { provider, channelId } = CONVERSATIONS[change.removes]
      const kept = spec[provider]?.filter(group => group.channelId !== channelId)
      if (kept && kept.length < spec[provider]!.length) {
        if (kept.length) spec[provider] = kept
        else delete spec[provider]
      }
    }
    if ('name' in change) spec.teamsSettings!.appName = change.name
    const { botHandle, replyOnlyWhenMentioned = false } = spec.telegramSettings ?? {}
    const handle = 'handle' in change ? change.handle : botHandle
    if (handle || spec.telegram?.length) {
      spec.telegramSettings = { ...(handle ? { botHandle: handle } : {}), replyOnlyWhenMentioned }
    } else delete spec.telegramSettings
    spec.slackSettings = { replyInThreads: false, ...spec.slackSettings }
    return spec
  }
}

/** A Telegram bot with a handle and one chat, or one that has only its reply setting. */
function storedSpec(start: 'complete' | 'only a reply setting'): Spec {
  return {
    hostRef: 'agent-a',
    access: { mode: 'members', users: ['user-1'], teams: [] },
    credentialsSecretRef: { name: `cc-${CHANNEL}-credentials` },
    // The page writes these two blocks with one key more: a base built from the
    // form differs from what is stored here.
    telegramSettings:
      start === 'complete' ? { botHandle: '@ops_bot' } : { replyOnlyWhenMentioned: true },
    slackSettings: { botHandle: 'Evenfire' },
    teamsSettings: {
      appName: 'Ops Bot',
      appId: '00000000-0000-4000-8000-00000000000a',
      tenantId: 'tenant-fixture',
    },
    ...(start === 'complete' ? { telegram: [storedGroup('group by person 1')] } : {}),
    teams: [storedGroup('Teams chat of person 1')],
  }
}

// ---------------------------------------------------------------------------
// The reference
// ---------------------------------------------------------------------------

/** The settings a write left. `null` is a value or a provider that is not stored. */
type Written = {
  telegram: { handle: string; onlyMentions: boolean | null } | null
  teams: string
  workspace: string | null
  threads: boolean | null
}
/** What the server held at one moment: the last settings write and the conversations. */
type Moment = { write: number; conversations: ConversationId[] }
type Typed = { handle: string; name: string }

/** One press of Save or one confirmed deletion. */
type Operation = {
  removal: Removal | null
  /** Whether the form differed from what the page last saw saved. */
  dirty: boolean
  /** The settings write the operator's edits started from. */
  startedFrom: number
  sends: Written
  /** The page knows those settings only from the answer of its previous save: no read back worked. */
  startedFromAnswer: boolean
  requests: string[]
  outcome: 'unsent' | 'no usable answer' | 'accepted' | Refusal
  /** What the accepted write left, when its answer said so. */
  answered: Moment | null
  written: boolean
  reads: (Moment | 'failed')[]
  keysRead: boolean
  secret: 'unsent' | 'saved' | 'failed'
}

/** The page the operator has open. */
type OpenPage = {
  loaded: Moment | null
  ready: boolean
  /** The settings write behind the values the page compares its form with. */
  knows: number
  knowsFromAnswer: boolean
  shows: ConversationId[]
  saved: Typed
  typed: Typed
  secret: string
  owesRefresh: boolean
  operation: Operation | null
  /** The settings blocks of every channel object the server gave this page, polls left out. */
  given: unknown[]
}

/** An accepted save between the route's read and its write. */
type Fence = { touched: boolean; changed: boolean }

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

function newPage(): OpenPage {
  return {
    loaded: null,
    ready: false,
    knows: -1,
    knowsFromAnswer: false,
    shows: [],
    saved: { handle: '', name: '' },
    typed: { handle: '', name: '' },
    secret: '',
    owesRefresh: false,
    operation: null,
    given: [],
  }
}

class Reference {
  writes: Written[]
  conversations: Set<ConversationId>
  page = newPage()
  fences = new Set<Fence>()
  secrets = 0

  constructor(start: 'complete' | 'only a reply setting') {
    const complete = start === 'complete'
    this.writes = [
      {
        telegram: complete
          ? { handle: '@ops_bot', onlyMentions: null }
          : { handle: '', onlyMentions: true },
        teams: 'Ops Bot',
        workspace: null,
        threads: null,
      },
    ]
    this.conversations = new Set([
      ...(complete ? (['group by person 1'] as const) : []),
      'Teams chat of person 1',
    ])
  }

  last() {
    return this.writes.at(-1)!
  }

  now(): Moment {
    return { write: this.writes.length - 1, conversations: [...this.conversations] }
  }

  /** The page always sends a provider that has a value or a conversation, and spells out its flags. */
  private pageWrites(from: Written, typed: Typed, conversations: Iterable<ConversationId>) {
    const chats = [...conversations].some(id => CONVERSATIONS[id].provider === 'telegram')
    return {
      telegram:
        typed.handle || chats
          ? { handle: typed.handle, onlyMentions: from.telegram?.onlyMentions ?? false }
          : null,
      teams: typed.name,
      workspace: from.workspace,
      threads: from.threads ?? false,
    }
  }

  begin(removal: Removal | null): Operation {
    const { page } = this
    const operation: Operation = {
      removal,
      dirty: !same(page.typed, page.saved),
      startedFrom: page.knows,
      sends: this.pageWrites(
        this.writes[page.knows],
        page.typed,
        page.shows.filter(id => !isRemoved(id, removal))
      ),
      startedFromAnswer: page.knowsFromAnswer,
      requests: [],
      outcome: 'unsent',
      answered: null,
      written: false,
      reads: [],
      keysRead: false,
      secret: 'unsent',
    }
    page.operation = operation
    return operation
  }

  /** Why this save must be refused now. None: it must be accepted. */
  refusals(operation: Operation): Refusal[] {
    const chats = [...this.conversations].filter(
      id => CONVERSATIONS[id].provider === 'telegram' && !isRemoved(id, operation.removal)
    )
    return [
      ...(same(this.writes[operation.startedFrom], this.last())
        ? []
        : (['settings_base_changed'] as const)),
      ...(operation.sends.telegram === null && chats.length
        ? (['provider_has_conversations'] as const)
        : []),
    ]
  }

  private state() {
    return JSON.stringify([this.last(), [...this.conversations]])
  }

  /** Tells the saves that wait to be written that something came in between. */
  private moved(before: string) {
    const changed = before !== this.state()
    for (const fence of this.fences) {
      fence.touched = true
      fence.changed ||= changed
    }
    return changed
  }

  accept(operation: Operation) {
    const before = this.state()
    this.writes.push(operation.sends)
    for (const id of this.conversations) {
      if (isRemoved(id, operation.removal)) this.conversations.delete(id)
    }
    this.moved(before)
    operation.written = true
  }

  /** Returns whether the change of the other person changed the channel. */
  land(change: OtherChange): boolean {
    const before = this.state()
    const last = this.last()
    if (change.by === 'operator') {
      if ('removes' in change) {
        const { provider, channelId } = CONVERSATIONS[change.removes]
        for (const id of this.conversations) {
          if (isRemoved(id, { provider, channelId })) this.conversations.delete(id)
        }
      }
      const typed = {
        handle: 'handle' in change ? change.handle : (last.telegram?.handle ?? ''),
        name: 'name' in change ? change.name : last.teams,
      }
      this.writes.push(this.pageWrites(last, typed, this.conversations))
    } else if ('confirmsSlackIn' in change) {
      if (last.workspace === null) this.writes.push({ ...last, workspace: change.confirmsSlackIn })
    } else if ('unlinks' in change) {
      this.conversations.delete(change.unlinks)
    } else if (CONVERSATIONS[change.confirms].provider === 'teams' || last.telegram) {
      this.conversations.add(change.confirms)
    }
    return this.moved(before)
  }

  /** The page shows what the server held at `moment`; the form starts again from it. */
  show(moment: Moment, fromAnswer = false) {
    const { page } = this
    const { telegram, teams } = this.writes[moment.write]
    page.knows = moment.write
    page.knowsFromAnswer = fromAnswer
    page.shows = moment.conversations
    page.saved = { handle: telegram?.handle ?? '', name: teams }
    page.typed = page.saved
  }
}

function isRemoved(id: ConversationId, removal: Removal | null) {
  const { provider, channelId } = CONVERSATIONS[id]
  return removal?.provider === provider && removal.channelId === channelId
}

// ---------------------------------------------------------------------------
// The page's requests
// ---------------------------------------------------------------------------

/** How the next request of a kind ends instead of with its normal answer. */
const ENDINGS = {
  'save channel': [
    'fails before the write',
    'fails after the write',
    'has no answer and was not written',
    'has no answer and was written',
    'is answered without the channel',
  ],
  'read channel': ['fails before the write', 'has no answer and was not written'],
  'read keys': ['fails before the write'],
  'save secret': ['fails before the write', 'fails after the write'],
} as const
type RequestKind = keyof typeof ENDINGS
type Ending = (typeof ENDINGS)[RequestKind][number]
type Fault = { kind: RequestKind; ending: Ending }

type Real = {
  scheduler: fc.Scheduler
  server: ChannelServer
  faults: Fault[]
  /** Failed expectations of the request handlers: the page would catch them as request errors. */
  broken: unknown[]
}

function apiFailure(status: number, statusText: string, body: Record<string, unknown>) {
  return api.formatApiError(new Response(null, { status, statusText }), JSON.stringify(body))
}

function throwFailure(ending: Ending): never {
  if (ending.startsWith('has no answer')) throw new Error(api.REQUEST_TIMED_OUT_MESSAGE)
  throw apiFailure(500, 'Internal Server Error', {
    error: 'Internal Server Error',
    correlationId: 'fixture-correlation',
  })
}

/** The settings of a raw spec in the words of the reference. */
function written(spec: Pick<Spec, 'telegramSettings' | 'slackSettings' | 'teamsSettings'>) {
  const { telegramSettings: telegram, slackSettings: slack, teamsSettings: teams } = spec
  return {
    telegram: telegram
      ? {
          handle: telegram.botHandle ?? '',
          onlyMentions: telegram.replyOnlyWhenMentioned ?? null,
        }
      : null,
    teams: teams?.appName,
    workspace: slack?.workspaceId ?? null,
    threads: slack?.replyInThreads ?? null,
  }
}

/** The stored channel is the last settings write and the set of conversations. */
function expectSameStore(ref: Reference, server: ChannelServer) {
  expect(written(server.spec), 'stored settings').toEqual(ref.last())
  const stored = (['telegram', 'teams'] as const).flatMap(provider =>
    (server.spec[provider] ?? []).map(group => [provider, group.channelId, group.confirmedByUserId])
  )
  const expected = [...ref.conversations].map(id => {
    const { provider, channelId, person } = CONVERSATIONS[id]
    return [provider, channelId, person]
  })
  expect(stored.sort(), 'stored conversations').toEqual(expected.sort())
}

function blocksOf(spec: Spec) {
  return Object.fromEntries(
    SETTINGS_BLOCKS.filter(block => spec[block] !== undefined).map(block => [block, spec[block]])
  )
}

function installApi(ref: Reference, real: Real) {
  const { scheduler, server } = real
  function check(assertion: () => void) {
    try {
      assertion()
    } catch (error) {
      real.broken.push(error)
      throw error
    }
  }
  const turn = (label: string) => scheduler.schedule(Promise.resolve(), label)
  function takeFault(kind: RequestKind): Ending | undefined {
    const index = real.faults.findIndex(fault => fault.kind === kind)
    return index < 0 ? undefined : real.faults.splice(index, 1)[0].ending
  }
  /** An answer to a page that was reloaded in the meantime reaches nobody. */
  async function answerArrives(page: OpenPage, label: string) {
    await turn(label)
    if (page !== ref.page) await new Promise<never>(() => {})
  }

  async function readChannel(page: OpenPage) {
    const { operation } = page
    operation?.requests.push('read channel')
    const ending = operation ? takeFault('read channel') : undefined
    await turn('the read reaches the server')
    const answer = server.object()
    const moment = ref.now()
    await answerArrives(page, 'the read is answered')
    if (ending) {
      operation!.reads.push('failed')
      throwFailure(ending)
    }
    page.given.push(blocksOf(answer.spec))
    if (operation) operation.reads.push(moment)
    else page.loaded = moment
    return { item: answer }
  }

  async function pollStatus() {
    await turn('the status poll reaches the server')
    const answer = server.object()
    if (ref.page.ready && ref.page.knows < ref.writes.length - 1) {
      count('a poll brings newer settings')
    }
    await turn('the status poll is answered')
    return { item: answer }
  }

  async function readKeys(page: OpenPage) {
    const { operation } = page
    if (!operation) return { keys: ['telegram-bot-token', 'slack-bot-token', SECRET_KEY] }
    operation.requests.push('read keys')
    const ending = takeFault('read keys')
    await answerArrives(page, 'the key list is answered')
    if (ending) throwFailure(ending)
    operation.keysRead = true
    return { keys: ['telegram-bot-token', 'slack-bot-token', SECRET_KEY] }
  }

  async function saveSecret(page: OpenPage, body: unknown) {
    const operation = page.operation!
    operation.requests.push('save secret')
    check(() => expect(body).toEqual({ [SECRET_KEY]: page.secret }))
    const ending = takeFault('save secret')
    operation.secret = 'failed'
    await answerArrives(page, 'the secret is answered')
    if (ending) throwFailure(ending)
    operation.secret = 'saved'
    return {}
  }

  async function saveChannel(page: OpenPage, sent: unknown) {
    const operation = page.operation!
    const body = JSON.parse(JSON.stringify(sent)) as SaveBody
    operation.requests.push('save channel')
    operation.outcome = 'no usable answer'
    check(() => {
      // The body carries what the operator typed, names what they deleted, and
      // starts from settings the server gave this page, never from its form.
      expect(written(body.spec), 'settings sent').toEqual(operation.sends)
      expect(body.accessChange).toEqual({})
      expect(body.conversationRemoval ?? null, 'removal sent').toEqual(operation.removal)
      expect(page.given, 'base sent').toContainEqual(body.settingsBase)
      expect(written(body.settingsBase!), 'base sent').toEqual(ref.writes[operation.startedFrom])
    })
    const ending = takeFault('save channel')
    await turn('the save reaches the server')
    if (ending?.endsWith('before the write') || ending?.endsWith('was not written')) {
      await answerArrives(page, 'the save fails')
      throwFailure(ending)
    }

    const decision = server.decide(body)
    const due = ref.refusals(operation)
    let refusal = 'refusal' in decision ? decision.refusal : null
    check(() => {
      if (refusal) expect(due, `refused with ${refusal}`).toContain(refusal)
      else expect(due, 'accepted').toEqual([])
    })
    let answer = null
    let moment: Moment | null = null
    if (!('refusal' in decision)) {
      const fence: Fence = { touched: false, changed: false }
      ref.fences.add(fence)
      await turn('the save is written')
      ref.fences.delete(fence)
      if (decision.version !== server.version) {
        refusal = 'resource_changed'
        check(() => expect(fence.touched, 'a write came in between').toBe(true))
      } else {
        check(() => expect(fence.changed, 'a change came in between').toBe(false))
        witnessAccepted(ref, operation)
        server.write(decision.spec)
        ref.accept(operation)
        check(() => expectSameStore(ref, server))
        answer = server.object()
        moment = ref.now()
      }
    }

    await answerArrives(page, 'the save is answered')
    if (ending && ending !== 'is answered without the channel') throwFailure(ending)
    if (refusal) {
      operation.outcome = refusal
      throw apiFailure(409, 'Conflict', { error: 'conflict', reason: refusal })
    }
    operation.outcome = 'accepted'
    if (ending) return { accessChangeApplied: true }
    page.given.push(blocksOf(answer!.spec))
    operation.answered = moment
    return { ...answer, accessChangeApplied: true }
  }

  vi.mocked(api.apiGet).mockImplementation(async (path, _query, options) => {
    if (path === '/api/v1/admin/hosts') return { items: [{ metadata: { name: 'agent-a' } }] }
    if (path === `${CHANNEL_API}/slack-email-permission`) return { state: 'granted' }
    if (path === CREDENTIALS_API) return readKeys(ref.page)
    if (path === CHANNEL_API) return options?.signal ? pollStatus() : readChannel(ref.page)
    check(() => expect.unreachable(`unexpected read ${path}`))
  })
  vi.mocked(api.apiSend).mockImplementation(async (method, path, body) => {
    if (method === 'PUT' && path === CREDENTIALS_API) return saveSecret(ref.page, body)
    if (method === 'PUT' && path === CHANNEL_API) return saveChannel(ref.page, body)
    check(() => expect.unreachable(`unexpected request ${method} ${path}`))
  })
}

/** What an accepted save lived through, counted before it changes the reference. */
function witnessAccepted(ref: Reference, operation: Operation) {
  const { page } = ref
  count(operation.removal ? 'accepted deletion' : 'accepted save')
  if (operation.startedFromAnswer) count('accepted after a failed read back')
  if (operation.startedFrom < ref.writes.length - 1) count('accepted with settings that came back')
  if (page.operation !== operation) return count('accepted for a page that was left')
  if ([...ref.conversations].some(id => !page.shows.includes(id))) {
    count('a confirmation the page never saw survives a save')
  }
  if (page.shows.some(id => !ref.conversations.has(id) && !isRemoved(id, operation.removal))) {
    count('an entry that went away stays away after a save')
  }
}

// ---------------------------------------------------------------------------
// The page on screen
// ---------------------------------------------------------------------------

/**
 * The page is read with selectors: a query by role computes the accessibility of
 * the whole page, and this runs thousands of times.
 */
function one<T extends HTMLElement>(selector: string, text?: string): T {
  const found = [...document.querySelectorAll<T>(selector)].filter(
    element => text === undefined || element.textContent!.trim() === text
  )
  expect(found.length, `${selector} ${text ?? ''}`).toBeGreaterThan(0)
  return found[0]
}
const saveButton = () => one<HTMLButtonElement>('button[type="submit"]')
const isSaving = () => saveButton().textContent === 'Saving...'

function openTab(name: 'Telegram' | 'Slack' | 'Teams') {
  const tab = one('#ch-provider')
  if (tab.textContent!.includes(name)) return
  fireEvent.click(tab)
  const option = [...document.querySelectorAll('[role="option"]')].find(element =>
    element.textContent!.includes(name)
  )
  fireEvent.click(option!)
}

function shownTitles() {
  return [...document.querySelectorAll('.cu-channel-conversations-table__name')]
    .map(element => element.textContent!)
    .sort()
}

function banner() {
  const banners = [...document.querySelectorAll('[role="alert"]')].filter(
    element => !element.closest('.cu-channel-credentials')
  )
  expect(banners.length).toBeLessThanOrEqual(1)
  return banners[0]?.textContent ?? ''
}

async function flush() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

/** The form holds what the operator typed and the tables what the page was last told. */
function expectSamePage(ref: Reference) {
  const { page } = ref
  const titles = (provider: ListProvider) =>
    page.shows
      .filter(id => CONVERSATIONS[id].provider === provider)
      .map(id => TITLES[CONVERSATIONS[id].channelId])
      .sort()
  openTab('Slack')
  expect(one<HTMLInputElement>(SECRET_INPUT).value).toBe(page.secret)
  openTab('Teams')
  expect(one<HTMLInputElement>('#teams-app-name').value).toBe(page.typed.name)
  expect(shownTitles()).toEqual(titles('teams'))
  openTab('Telegram')
  expect(one<HTMLInputElement>('#telegram-bot-handle').value).toBe(page.typed.handle)
  expect(shownTitles()).toEqual(titles('telegram'))
  expect(saveButton().disabled, 'Save is disabled').toBe(
    same(page.typed, page.saved) && !page.secret && !page.owesRefresh
  )
}

/** The save or the deletion ended: what the page says and shows now. */
function finish(ref: Reference) {
  const { page } = ref
  const operation = page.operation!
  page.operation = null
  const { removal, outcome, answered, reads, requests, secret } = operation
  const text = banner()
  const sent = requests.indexOf('save channel')
  expect(requests.filter(request => request === 'save channel')).toHaveLength(
    removal || operation.dirty ? 1 : 0
  )
  if (secret === 'saved') {
    page.secret = ''
    page.owesRefresh = true
  }

  if (outcome !== 'accepted' && outcome !== 'unsent') {
    // The typed values stay, and the text says what to do.
    expect(text).toContain(
      outcome === 'no usable answer' ? MAY_BE_INCOMPLETE : REFUSAL_TEXT[outcome]
    )
    // Nothing else is written or read back on top of a save that may not be stored.
    expect(requests.slice(sent + 1)).toEqual(secret === 'saved' ? ['read keys'] : [])
    count(outcome === 'no usable answer' ? outcome : `refused with ${outcome}`)
    if (outcome === 'no usable answer' && operation.written) count('written without an answer')
    if (outcome === 'settings_base_changed' && operation.startedFromAnswer) {
      count('refused after a failed read back')
    }
    if (removal) count('a deletion that was not confirmed')
    expectSamePage(ref)
    return
  }

  if (outcome === 'accepted') {
    if (answered) ref.show(answered, true)
    else {
      // Without a channel in the answer the page keeps its base and what it sent.
      page.saved = page.typed
      page.shows = page.shows.filter(id => !isRemoved(id, removal))
      count('accepted without the channel in the answer')
    }
  }
  const last = reads.at(-1)
  const refreshed =
    last !== undefined &&
    last !== 'failed' &&
    (removal !== null || (reads.length === 2 && operation.keysRead))
  if (refreshed) {
    ref.show(last)
    if (!removal) page.owesRefresh = false
    if (answered && !same(answered, last)) count('a change between the write and the read back')
    if (secret !== 'failed') expect(text).toBe('')
  } else if (outcome === 'accepted') {
    page.owesRefresh = true
    expect(text).toContain(REFRESH_FAILED)
    count('accepted and not read back')
  } else expect(text).not.toBe('')
  expectSamePage(ref)
}

/** Follows the page after something was released. */
async function follow(ref: Reference, real: Real) {
  await flush()
  if (real.broken.length) throw real.broken[0]
  expectSameStore(ref, real.server)
  const { page } = ref
  if (!page.ready && page.loaded && document.querySelector('#ch-provider')) {
    page.ready = true
    ref.show(page.loaded)
    fireEvent.click(
      [...document.querySelectorAll('button')].find(button =>
        button.textContent!.includes('Connection and credentials')
      )!
    )
    expectSamePage(ref)
  }
  if (page.operation && !isSaving()) finish(ref)
  states.add(
    JSON.stringify([
      ref.last(),
      [...ref.conversations].sort(),
      page.ready && [ref.writes[page.knows], page.shows, page.typed, page.owesRefresh],
      page.operation && [page.operation.requests, page.operation.outcome],
    ])
  )
}

/** Releases everything that is pending, until the page rests. */
async function settle(ref: Reference, real: Real) {
  for (let round = 0; round < 50; round += 1) {
    await act(async () => {
      await real.scheduler.waitIdle()
    })
    await follow(ref, real)
    if (real.scheduler.count() === 0 && ref.page.ready && !ref.page.operation) return
  }
  throw new Error('the page still waits after 50 rounds')
}

// ---------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------

type Command = fc.AsyncCommand<Reference, Real>

function command(
  label: string,
  check: (ref: Readonly<Reference>) => boolean,
  run: (ref: Reference, real: Real) => Promise<void>
): Command {
  return { check, run, toString: () => label }
}
const idle = ({ page }: Readonly<Reference>) => page.ready && !page.operation

const openPage = command(
  'load the page',
  ({ page }) => page.ready,
  async (ref, real) => {
    count(ref.page.operation ? 'reload during a save' : 'reload')
    cleanup()
    ref.page = newPage()
    renderPage()
    await follow(ref, real)
  }
)

function renderPage() {
  render(
    <ToastProvider>
      <EditCommunicationChannelPage />
    </ToastProvider>
  )
}

const typeHandle = (handle: string) =>
  command(`type the handle "${handle}"`, idle, async ref => {
    openTab('Telegram')
    fireEvent.change(one('#telegram-bot-handle'), { target: { value: handle } })
    ref.page.typed = { ...ref.page.typed, handle }
  })

const typeName = (name: string) =>
  command(`type the Teams name "${name}"`, idle, async ref => {
    openTab('Teams')
    fireEvent.change(one('#teams-app-name'), { target: { value: name } })
    ref.page.typed = { ...ref.page.typed, name }
  })

const typeSecret = command('type a secret', idle, async ref => {
  openTab('Slack')
  const input = one<HTMLInputElement>(SECRET_INPUT)
  // The panel is closed while the page has no key list.
  if (input.disabled) return
  ref.secrets += 1
  ref.page.secret = `fixture-secret-${ref.secrets}`
  fireEvent.change(input, { target: { value: ref.page.secret } })
})

const save = command('save', idle, async (ref, real) => {
  const button = saveButton()
  // Disabled means nothing to save, which `expectSamePage` checks for this state.
  expectSamePage(ref)
  if (button.disabled) return
  ref.begin(null)
  fireEvent.click(button)
  await follow(ref, real)
})

const deleteConversation = (id: ConversationId) =>
  command(
    `delete the ${id}`,
    ref => idle(ref) && ref.page.shows.includes(id),
    async (ref, real) => {
      const { provider, channelId } = CONVERSATIONS[id]
      openTab(provider === 'telegram' ? 'Telegram' : 'Teams')
      fireEvent.click(one(`[aria-label="Actions for ${TITLES[channelId]}"]`))
      fireEvent.click(one('[role="menuitem"]', 'Delete'))
      await flush()
      ref.begin({ provider, channelId })
      fireEvent.click(one('[role="alertdialog"] button', 'Delete conversation'))
      await follow(ref, real)
    }
  )

const other = (change: OtherChange) =>
  command(
    `another person: ${JSON.stringify(change)}`,
    () => true,
    async (ref, real) => {
      void real.scheduler.schedule(Promise.resolve(), JSON.stringify(change)).then(() => {
        const { page } = ref
        real.server.land(change)
        if (!ref.land(change) || !page.ready) return
        count(page.operation ? 'a change lands during a save' : 'a change lands while editing')
      })
    }
  )

const nextRequest = (fault: Fault) =>
  command(
    `the next "${fault.kind}" ${fault.ending}`,
    () => true,
    async (_ref, real) => {
      real.faults.push(fault)
    }
  )

const pollStatusNow = command(
  'the status poll starts',
  ({ page }) => page.ready,
  async (ref, real) => {
    act(() => {
      vi.advanceTimersByTime(STATUS_POLL_MS)
    })
    await follow(ref, real)
  }
)

const releaseOne = command(
  'one thing happens',
  () => true,
  async (ref, real) => {
    if (real.scheduler.count() === 0) return
    await act(async () => {
      await real.scheduler.waitOne()
    })
    await follow(ref, real)
  }
)

const settleAll = command('everything pending happens', () => true, settle)

const anyId = fc.constantFrom(...CONVERSATION_IDS)
const anyChange: fc.Arbitrary<OtherChange> = fc.oneof(
  fc.constantFrom(...HANDLES).map(handle => ({ by: 'operator' as const, handle })),
  fc.constantFrom(...NAMES).map(name => ({ by: 'operator' as const, name })),
  anyId.map(removes => ({ by: 'operator' as const, removes })),
  { weight: 3, arbitrary: anyId.map(confirms => ({ by: 'person' as const, confirms })) },
  { weight: 2, arbitrary: anyId.map(unlinks => ({ by: 'person' as const, unlinks })) },
  fc.constant({ by: 'person' as const, confirmsSlackIn: 'T0FIXTURE' })
)
const anyFault: fc.Arbitrary<Fault> = fc.oneof(
  ...(Object.keys(ENDINGS) as RequestKind[]).map(kind =>
    fc.constantFrom<Ending>(...ENDINGS[kind]).map(ending => ({ kind, ending }))
  )
)
const anyCommands = fc.commands(
  [
    fc.constantFrom(...HANDLES).map(typeHandle),
    fc.constantFrom(...NAMES).map(typeName),
    fc.constant(typeSecret),
    fc.constant(save),
    fc.constant(save),
    anyId.map(deleteConversation),
    anyChange.map(other),
    anyChange.map(other),
    anyFault.map(nextRequest),
    // A load and a poll take the place of other commands, so they share one.
    fc.constantFrom(pollStatusNow, openPage),
    // A save waits for up to nine things to happen.
    fc.constant(releaseOne),
    fc.constant(releaseOne),
    fc.constant(releaseOne),
    fc.constant(releaseOne),
    fc.constant(settleAll),
    fc.constant(settleAll),
  ],
  { maxCommands: 40, size: 'max' }
)

/**
 * What happened before the random commands. Each one leads to a state that short
 * random sequences seldom reach; the scheduler still orders its requests.
 */
const OPENINGS: Record<string, { start?: 'only a reply setting'; commands: Command[] }> = {
  nothing: { commands: [] },
  'a chat is confirmed, then a save': {
    commands: [
      other({ by: 'person', confirms: 'private chat of person 1' }),
      releaseOne,
      typeName('Alt Bot'),
      save,
    ],
  },
  'a person unlinks, then a save': {
    commands: [
      other({ by: 'person', unlinks: 'Teams chat of person 1' }),
      releaseOne,
      typeHandle('@alt_bot'),
      save,
    ],
  },
  'another operator saves, then a save': {
    commands: [
      other({ by: 'operator', name: 'Alt Bot' }),
      releaseOne,
      typeHandle('@alt_bot'),
      save,
    ],
  },
  'a save is not read back, then an edit and a save': {
    commands: [
      typeHandle('@alt_bot'),
      nextRequest({ kind: 'read channel', ending: 'fails before the write' }),
      save,
      settleAll,
      typeName('Alt Bot'),
      save,
    ],
  },
  'a save is not read back, another operator saves, then a save': {
    commands: [
      typeHandle('@alt_bot'),
      nextRequest({ kind: 'read channel', ending: 'has no answer and was not written' }),
      save,
      settleAll,
      other({ by: 'operator', name: 'Alt Bot' }),
      releaseOne,
      typeHandle('@ops_bot'),
      save,
    ],
  },
  'a save is written without an answer, then sent again': {
    commands: [
      typeHandle('@alt_bot'),
      nextRequest({ kind: 'save channel', ending: 'has no answer and was written' }),
      save,
      settleAll,
      save,
    ],
  },
  'a deletion, then a save': {
    commands: [
      deleteConversation('group by person 1'),
      settleAll,
      typeHandle('@alt_bot'),
      save,
      settleAll,
    ],
  },
  'Telegram is turned off while a chat is confirmed': {
    commands: [
      deleteConversation('group by person 1'),
      settleAll,
      other({ by: 'person', confirms: 'group by person 2' }),
      typeHandle(''),
      releaseOne,
      save,
    ],
  },
  'a first chat is confirmed on a bot without a handle': {
    start: 'only a reply setting',
    commands: [
      other({ by: 'person', confirms: 'private chat of person 1' }),
      releaseOne,
      typeName('Alt Bot'),
      save,
    ],
  },
}

beforeEach(() => {
  // Only the status poll runs on an interval; a command starts it.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.clearAllMocks()
})

it('keeps the changes of everybody while an operator edits, saves and deletes', async () => {
  const seed = Date.now() % 0x7fffffff
  await fc.assert(
    fc
      .asyncProperty(
        fc.constantFrom(...Object.keys(OPENINGS)),
        fc.scheduler(),
        anyCommands,
        async (opening, scheduler, commands) => {
          const { start = 'complete', commands: first } = OPENINGS[opening]
          const ref = new Reference(start)
          const server = new ChannelServer(storedSpec(start))
          const real: Real = { scheduler, server, faults: [], broken: [] }
          installApi(ref, real)
          renderPage()
          await settle(ref, real)
          for (const step of first) await step.run(ref, real)
          await fc.asyncModelRun(() => ({ model: ref, real }), commands)
          await settle(ref, real)
          expectSamePage(ref)
          count('at rest')
        }
      )
      .afterEach(cleanup),
    { seed, numRuns: 100 }
  )
  // The run reached what it is about: several hundred distinct states. On a
  // failure, fast-check prints the seed and the path; here `seed` repeats the run.
  expect(states.size, `distinct states (seed ${seed})`).toBeGreaterThan(100)
  for (const witness of [
    'accepted save',
    'accepted deletion',
    'refused with settings_base_changed',
    'refused with provider_has_conversations',
    'a confirmation the page never saw survives a save',
    'an entry that went away stays away after a save',
    'accepted and not read back',
    'accepted after a failed read back',
    'refused after a failed read back',
    'a change lands while editing',
    'a change lands during a save',
    'no usable answer',
    'at rest',
  ]) {
    expect(counts[witness] ?? 0, `${witness} (seed ${seed})`).toBeGreaterThan(0)
  }
}, 240_000)
