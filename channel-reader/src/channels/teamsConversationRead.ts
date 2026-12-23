/**
 * The requests of one Teams conversation read: the pages of Microsoft Graph and
 * the member checks of the Bot Connector. What the entries mean is decided in
 * `teamsContextRead.ts`.
 */
import { logCaughtError } from '../safeLog'
import {
  TeamsContextReadError,
  type TeamsContextReadFailureReason,
  type TeamsConversationEntries,
  type TeamsConversationReadRequest,
  type TeamsConversationReader,
  type TeamsGraphMessage,
  type TeamsReadTarget,
} from '../teamsContextTypes'
import { readBoundedResponseBytes } from './downloadStream'

const GRAPH_ORIGIN = 'https://graph.microsoft.com'
const GRAPH_PATH = '/v1.0/'
const GRAPH_PAGE_SIZE = 50
const READ_TIME_MS = 30_000
const REQUEST_TIMEOUT_MS = 15_000
const MAX_ANSWER_BYTES = 8 * 1024 * 1024
const MAX_MEMBER_CHECKS = 50
const MEMBER_VERDICT_TTL_MS = 10 * 60 * 1000
const MAX_MEMBER_VERDICTS = 5000

/**
 * Least time between the starts of two requests of one conversation. Graph
 * allows one message request per second per conversation; the Bot Connector 14
 * member requests.
 */
const REQUEST_INTERVAL_MS = { graph: 1200, member: 100 } as const

type RequestKind = keyof typeof REQUEST_INTERVAL_MS

/** The login service answered without a token. */
export class TeamsTokenRefusedError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
  }
}

/** Whether a person is a full member of the organization, by conversation and object id. */
export class TeamsMemberVerdicts {
  private readonly verdicts = new Map<string, { member: boolean; expiresAtMs: number }>()

  get(conversationKey: string, userId: string): boolean | undefined {
    const verdict = this.verdicts.get(verdictKey(conversationKey, userId))
    return verdict && performance.now() < verdict.expiresAtMs ? verdict.member : undefined
  }

  set(conversationKey: string, userId: string, member: boolean): void {
    const key = verdictKey(conversationKey, userId)
    // A Map iterates in insertion order: a verdict asked again becomes the newest.
    this.verdicts.delete(key)
    if (this.verdicts.size >= MAX_MEMBER_VERDICTS) {
      for (const oldest of this.verdicts.keys()) {
        this.verdicts.delete(oldest)
        break
      }
    }
    this.verdicts.set(key, { member, expiresAtMs: performance.now() + MEMBER_VERDICT_TTL_MS })
  }
}

const verdictKey = (conversationKey: string, userId: string): string =>
  JSON.stringify([conversationKey, userId])

/** What a read uses of the adapter: one connection, from `connect` to the next change. */
export interface TeamsReadConnection {
  readonly appId: string
  /** Null when the adapter has no credentials. */
  readonly tenantId: string | null
  readonly memberVerdicts: TeamsMemberVerdicts
  /** False once the adapter was connected or disconnected again. */
  isCurrent(): boolean
  graphToken(signal: AbortSignal): Promise<string>
  botToken(signal: AbortSignal): Promise<string>
  /** Forgets `token` when it is still the cached one. */
  dropGraphToken(token: string): void
  dropBotToken(token: string): void
}

interface TurnWaiter {
  place: number
  start: () => void
}

/** The reads of one conversation. */
interface ConversationTurns {
  /** Whether a read has the turn. */
  busy: boolean
  /** By place, the first one next. */
  waiting: TurnWaiter[]
  lastStartMs: Record<RequestKind, number>
}

/**
 * Microsoft counts the requests of a conversation, whoever makes them: two bots
 * of this process share the turns, and a new connection does not reset them.
 */
const turnsByConversation = new Map<string, ConversationTurns>()
let lastPlace = 0

function conversationTurns(key: string): ConversationTurns {
  const now = performance.now()
  for (const [otherKey, turns] of turnsByConversation) {
    const lastStartMs = Math.max(turns.lastStartMs.graph, turns.lastStartMs.member)
    if (!turns.busy && now - lastStartMs > REQUEST_INTERVAL_MS.graph) {
      turnsByConversation.delete(otherKey)
    }
  }
  let turns = turnsByConversation.get(key)
  if (!turns) {
    turns = { busy: false, waiting: [], lastStartMs: { graph: -Infinity, member: -Infinity } }
    turnsByConversation.set(key, turns)
  }
  return turns
}

function startTimer(ms: number, onEnd: () => void): NodeJS.Timeout {
  const timer = setTimeout(onEnd, Math.ceil(ms))
  timer.unref()
  return timer
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => startTimer(ms, resolve))

/** Resolves true with the turn, or false when `limitMs` ends first. */
function waitForTurn(turns: ConversationTurns, place: number, limitMs: number): Promise<boolean> {
  if (!turns.busy) {
    turns.busy = true
    return Promise.resolve(true)
  }
  return new Promise(resolve => {
    const timer = startTimer(limitMs, () => {
      turns.waiting.splice(turns.waiting.indexOf(waiter), 1)
      resolve(false)
    })
    const waiter: TurnWaiter = {
      place,
      start: () => {
        clearTimeout(timer)
        resolve(true)
      },
    }
    turns.waiting.push(waiter)
    turns.waiting.sort((a, b) => a.place - b.place)
  })
}

function endTurn(turns: ConversationTurns): void {
  const next = turns.waiting.shift()
  if (next) next.start()
  else turns.busy = false
}

class RequestTimeoutError extends Error {}

/**
 * The Bot Connector cannot serve now, or the read's time ended: the people not
 * asked yet stay without an answer and the read goes on.
 */
class MemberChecksStoppedError extends Error {}

/** Runs one request. It ends after `limitMs` even when its stream ignores the signal. */
async function withinTime<T>(
  limitMs: number,
  request: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const timeOver = new Promise<never>((_, reject) => {
    timer = startTimer(limitMs, () => {
      const error = new RequestTimeoutError('teams_request_timeout')
      reject(error)
      controller.abort(error)
    })
  })
  try {
    return await Promise.race([request(controller.signal), timeOver])
  } finally {
    clearTimeout(timer)
  }
}

function readError(
  reason: TeamsContextReadFailureReason,
  detail: string,
  options?: ErrorOptions
): TeamsContextReadError {
  return new TeamsContextReadError(reason, 'teams conversation read failed', detail, options)
}

const unavailable = (detail: string, options?: ErrorOptions): TeamsContextReadError =>
  readError('teams_unavailable', detail, options)

/** The error of a request that got no usable answer. */
function requestError(error: unknown): TeamsContextReadError {
  if (error instanceof TeamsContextReadError) return error
  if (error instanceof TeamsTokenRefusedError) {
    return unavailable(`token_http_${error.status}`, { cause: error })
  }
  return unavailable(error instanceof RequestTimeoutError ? 'request_timeout' : 'network_error', {
    cause: error,
  })
}

function graphStatusError(status: number): TeamsContextReadError {
  const detail = `graph_http_${status}`
  if (status === 403) return readError('permission_missing', detail)
  if (status === 404) return readError('conversation_not_found', detail)
  if (status === 429) return readError('rate_limited', detail)
  return unavailable(detail)
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The parser's message quotes the answer, so it is not kept.
    throw unavailable('answer_not_json')
  }
}

/** One id in a path. An empty or dot segment would name another resource. */
function pathSegment(id: string): string {
  if (id === '' || id === '.' || id === '..') throw unavailable('id_refused')
  try {
    return encodeURIComponent(id)
  } catch (error) {
    // Half of a surrogate pair has no encoding.
    throw unavailable('id_refused', { cause: error })
  }
}

/** The first post of a thread, or null, and the first page of the list. */
function conversationUrls(target: TeamsReadTarget): { root: string | null; list: string } {
  const base = `${GRAPH_ORIGIN}${GRAPH_PATH}`
  const top = `$top=${GRAPH_PAGE_SIZE}`
  if (target.scope === 'chat') {
    const messages = `${base}chats/${pathSegment(target.chatId)}/messages`
    return { root: null, list: `${messages}?${top}&$orderby=createdDateTime%20desc` }
  }
  const team = pathSegment(target.teamGroupId)
  const messages = `${base}teams/${team}/channels/${pathSegment(target.channelId)}/messages`
  if (target.scope === 'channel') return { root: null, list: `${messages}?${top}` }
  const root = `${messages}/${pathSegment(target.rootId)}`
  return { root, list: `${root}/replies?${top}` }
}

function graphMessage(value: unknown): TeamsGraphMessage {
  const message = recordValue(value)
  if (!message || typeof message.id !== 'string' || !/^\d+$/.test(message.id)) {
    throw unavailable('message_id_invalid')
  }
  return message as Record<string, unknown> & { id: string }
}

/** A next link is requested with the Graph token, so it must stay in Graph. */
function graphNextLink(value: unknown): string | null {
  if (value === undefined) return null
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null
  if (
    !url ||
    url.origin !== GRAPH_ORIGIN ||
    !url.pathname.startsWith(GRAPH_PATH) ||
    url.username ||
    url.password
  ) {
    throw unavailable('next_link_refused')
  }
  return url.href
}

function graphPage(value: unknown): { messages: TeamsGraphMessage[]; nextLink: string | null } {
  const page = recordValue(value)
  if (!page || !Array.isArray(page.value)) throw unavailable('answer_not_a_list')
  return {
    messages: page.value.map(graphMessage),
    nextLink: graphNextLink(page['@odata.nextLink']),
  }
}

/** Whether the Bot Connector's member is a full member of the tenant, not a guest. */
function isOrganizationMember(
  member: Record<string, unknown>,
  userId: string,
  tenantId: string
): boolean {
  const { aadObjectId, tenantId: memberTenantId, userRole, userPrincipalName } = member
  return (
    typeof aadObjectId === 'string' &&
    aadObjectId.toLowerCase() === userId &&
    typeof memberTenantId === 'string' &&
    memberTenantId.toLowerCase() === tenantId.toLowerCase() &&
    userRole === 'user' &&
    !(typeof userPrincipalName === 'string' && userPrincipalName.includes('#EXT#'))
  )
}

/** Answers that say the service cannot serve now, not that it refuses the question. */
const isTemporaryStatus = (status: number): boolean => status === 429 || status >= 500

export class TeamsConversationRead implements TeamsConversationReader {
  readonly appId: string
  private readonly key: string
  private readonly place = ++lastPlace
  private readonly endsAtMs = performance.now() + READ_TIME_MS
  private memberChecksLeft = MAX_MEMBER_CHECKS

  /** `serviceBase` is the allowed service URL without its last slash, or null. */
  constructor(
    request: TeamsConversationReadRequest,
    private readonly serviceBase: string | null,
    private readonly connection: TeamsReadConnection
  ) {
    this.appId = connection.appId
    this.key = request.conversationKey
  }

  remainingMs(): number {
    // Whole milliseconds: `AbortSignal.timeout` refuses a fraction.
    return Math.max(0, Math.floor(this.endsAtMs - performance.now()))
  }

  assertConnected(): void {
    if (!this.connection.isCurrent()) throw unavailable('connection_changed')
  }

  async readEntries(
    target: TeamsReadTarget,
    maxEntries: number,
    questionId: string
  ): Promise<TeamsConversationEntries> {
    this.requireTenantId()
    const urls = conversationUrls(target)
    const turns = conversationTurns(this.key)
    const hasTurn = await waitForTurn(turns, this.place, this.remainingMs())
    try {
      this.assertConnected()
      // The interval since the previous read's last request is part of the wait.
      if (!hasTurn || !(await this.waitForInterval('graph'))) {
        throw readError('rate_limited', 'turn_time_over')
      }
      return await this.readPages(urls, maxEntries, questionId)
    } finally {
      if (hasTurn) endTurn(turns)
    }
  }

  async organizationMembers(userIds: readonly string[]): Promise<ReadonlySet<string>> {
    const tenantId = this.requireTenantId()
    this.assertConnected()
    const members = new Set<string>()
    const unknown: string[] = []
    for (const userId of userIds) {
      const member = this.connection.memberVerdicts.get(this.key, userId)
      if (member === undefined) unknown.push(userId)
      else if (member) members.add(userId)
    }
    const toAsk = unknown.slice(0, this.memberChecksLeft)
    if (toAsk.length === 0) return members
    if (this.serviceBase === null) throw unavailable('service_url_refused')

    const conversation = `${this.serviceBase}/v3/conversations/${pathSegment(this.key)}`
    try {
      const token = await this.botToken()
      for (const userId of toAsk) {
        const url = `${conversation}/members/${pathSegment(userId)}`
        const member = await this.checkMember(url, token, userId, tenantId)
        this.connection.memberVerdicts.set(this.key, userId, member)
        if (member) members.add(userId)
      }
    } catch (error) {
      if (!(error instanceof MemberChecksStoppedError)) throw error
      this.memberChecksLeft = 0
      logCaughtError('warn', 'teams_member_checks_stopped', error)
    }
    return members
  }

  private requireTenantId(): string {
    const { tenantId } = this.connection
    if (tenantId === null) throw unavailable('credentials_missing')
    return tenantId
  }

  /** Waits until the next request of `kind` may start; false when the read's time ends first. */
  private async waitForInterval(kind: RequestKind): Promise<boolean> {
    for (;;) {
      const leftMs = this.remainingMs()
      if (leftMs === 0) return false
      const waitMs = this.intervalLeftMs(kind)
      if (waitMs <= 0) return true
      await sleep(Math.min(waitMs, leftMs))
      this.assertConnected()
    }
  }

  private intervalLeftMs(kind: RequestKind): number {
    const { lastStartMs } = conversationTurns(this.key)
    return lastStartMs[kind] + REQUEST_INTERVAL_MS[kind] - performance.now()
  }

  /** `waitForInterval`, and takes the start: the caller makes its request at once. */
  private async takeStart(kind: RequestKind): Promise<boolean> {
    while (await this.waitForInterval(kind)) {
      // Another read can have taken it since the wait ended, so the check and
      // the mark are one step.
      if (this.intervalLeftMs(kind) <= 0) {
        conversationTurns(this.key).lastStartMs[kind] = performance.now()
        return true
      }
    }
    return false
  }

  private requestLimitMs(): number {
    return Math.min(REQUEST_TIMEOUT_MS, this.remainingMs())
  }

  /** One GET. The body is read only for a status in `bodyStatuses`; else `text` is null. */
  private async get(
    url: string,
    token: string,
    bodyStatuses: readonly number[]
  ): Promise<{ status: number; text: string | null }> {
    return withinTime(this.requestLimitMs(), async signal => {
      const response = await fetch(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        redirect: 'manual',
        signal,
      })
      const { status } = response
      if (!bodyStatuses.includes(status)) {
        // Only the status is used, so a body that cannot be cancelled changes nothing.
        void response.body?.cancel().catch(() => undefined)
        return { status, text: null }
      }
      const answer = await readBoundedResponseBytes(response, MAX_ANSWER_BYTES)
      if (!answer.ok) throw unavailable('answer_too_large')
      return { status, text: answer.bytes.toString('utf8') }
    })
  }

  private async readPages(
    urls: { root: string | null; list: string },
    maxEntries: number,
    questionId: string
  ): Promise<TeamsConversationEntries> {
    const token = await this.graphToken()
    const root = urls.root === null ? null : graphMessage(await this.graphGet(urls.root, token))
    // By id: a message can be on two pages when somebody writes between the requests.
    const entries = new Map<string, TeamsGraphMessage>()
    let nextUrl: string | null = urls.list
    let held = 0
    do {
      const page = graphPage(await this.graphGet(nextUrl, token))
      for (const message of page.messages) {
        if (!entries.has(message.id)) entries.set(message.id, message)
      }
      nextUrl = page.nextLink
      held = entries.size - (entries.has(questionId) ? 1 : 0)
    } while (nextUrl !== null && held < maxEntries)
    return { root, entries: [...entries.values()], hasMore: nextUrl !== null }
  }

  private async graphToken(): Promise<string> {
    let token: string
    try {
      token = await withinTime(this.requestLimitMs(), signal => this.connection.graphToken(signal))
    } catch (error) {
      this.assertConnected()
      throw requestError(error)
    }
    this.assertConnected()
    return token
  }

  private async graphGet(url: string, token: string): Promise<unknown> {
    if (!(await this.takeStart('graph'))) throw unavailable('time_over')
    let answer: { status: number; text: string | null }
    try {
      answer = await this.get(url, token, [200])
    } catch (error) {
      this.assertConnected()
      throw requestError(error)
    }
    this.assertConnected()
    if (answer.status === 401) this.connection.dropGraphToken(token)
    if (answer.text === null) throw graphStatusError(answer.status)
    return parseJson(answer.text)
  }

  private async botToken(): Promise<string> {
    if (this.remainingMs() === 0) throw new MemberChecksStoppedError('time_over')
    let token: string
    try {
      token = await withinTime(this.requestLimitMs(), signal => this.connection.botToken(signal))
    } catch (error) {
      this.assertConnected()
      if (error instanceof TeamsTokenRefusedError && !isTemporaryStatus(error.status)) {
        throw requestError(error)
      }
      throw new MemberChecksStoppedError('token_unavailable', { cause: error })
    }
    this.assertConnected()
    return token
  }

  private async checkMember(
    url: string,
    token: string,
    userId: string,
    tenantId: string
  ): Promise<boolean> {
    if (!(await this.takeStart('member'))) throw new MemberChecksStoppedError('time_over')
    this.memberChecksLeft -= 1
    let answer: { status: number; text: string | null }
    try {
      answer = await this.get(url, token, [200, 404])
    } catch (error) {
      this.assertConnected()
      if (error instanceof TeamsContextReadError) throw error
      throw new MemberChecksStoppedError('request_failed', { cause: error })
    }
    this.assertConnected()
    const { status, text } = answer
    if (isTemporaryStatus(status)) throw new MemberChecksStoppedError(`member_http_${status}`)
    if (status === 401) this.connection.dropBotToken(token)
    if (text === null) throw unavailable(`member_http_${status}`)
    const body = recordValue(parseJson(text))
    if (status === 404) {
      if (recordValue(body?.error)?.code !== 'MemberNotFoundInConversation') {
        throw unavailable('member_http_404')
      }
      return false
    }
    if (!body) throw unavailable('member_answer_invalid')
    return isOrganizationMember(body, userId, tenantId)
  }
}

/** How many conversations have turns in memory: those with a read or a recent request. */
export const conversationTurnsSize = (): number => turnsByConversation.size
