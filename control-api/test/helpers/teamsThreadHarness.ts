import express from 'express'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Pool } from 'pg'
import {
  TEAMS_ACTIVITY,
  teamsMention,
  teamsThreadReply,
} from '../../../workflow-approval-request-reader/test/fixtures/teamsActivities.js'
import { createApp } from '../../src/app.js'
import { encodeTeamsTargetId } from '../../src/utils/teamsTargetId.js'
import type { MockGateway } from '../mockGateway.js'
import {
  type TeamsPerson,
  type ThreadSender,
  grantDirectAccess,
  linkPerson,
  personWithUser,
  strangerInTeams,
} from './teamsThreadParticipationHarness.js'
import type { Author, AuthorRead, ThreadState } from './teamsThreadReferenceModel.js'

/**
 * What the Teams thread participation model runs on: the real reader and the real
 * control-api routes in one process, a fake Microsoft (Bot Framework keys, app tokens,
 * Graph, Bot Connector members) at `fetch`, and `StepDriver`, which holds every step of
 * every route call until the test releases it.
 */

const NAMESPACE = 'channels'
const DELIVERY_HEADER = 'x-model-delivery'
/** Never resolved: `fetch` calls to it go to the replica the delivery names. */
const CONTROL_API_URL = 'http://control-api.invalid'
const OPENID_ISSUER = 'https://api.botframework.com'
const JWKS_URL = 'https://login.botframework.com/v1/.well-known/keys'
const SIGNING_KEY_ID = 'fixture-signing-key'
export const READER_TOKEN = 'dev-wa-reader-token'

// ─── Bots and messages ──────────────────────────────────────────────────────

/** Our two bots. Each has its own communication channel. */
export type OurBot = 'A' | 'B'
/** Who a message can mention: our bots, a bot of somebody else, a person. */
export type Mentionable = OurBot | 'C' | 'P'

export type TeamsApp = {
  bot: OurBot
  name: string
  appId: string
  targetId: string
  ref: string
  host: string
}

const SOMEBODY_ELSES_BOT_ID = '00000000-0000-4000-8000-00000000c0c0'

export async function seedTeamsApp(gateway: MockGateway, bot: OurBot): Promise<TeamsApp> {
  const name = `teams-${bot.toLowerCase()}-${randomUUID().slice(0, 8)}`
  const appId = randomUUID()
  gateway.seedSecret(`${name}-credentials`, NAMESPACE, {
    data: {
      'teams-app-password': Buffer.from(`fixture-password-${name}`, 'utf8').toString('base64'),
    },
  })
  await gateway.createResource(
    'communicationchannels',
    {
      metadata: { name },
      spec: {
        credentialsSecretRef: { name: `${name}-credentials` },
        hostRef: `host-${name}`,
        teamsSettings: { appId, appName: `Bot ${bot}`, tenantId: TEAMS_ACTIVITY.tenantId },
      },
    },
    NAMESPACE
  )
  return {
    bot,
    name,
    appId,
    targetId: encodeTeamsTargetId(NAMESPACE, name),
    ref: `${NAMESPACE}/${name}`,
    host: `host-${name}`,
  }
}

/** The person behind each kind of author. */
export type People = Record<Author, TeamsPerson>

/**
 * Four new people for two new apps. What each of them is comes from what is stored and
 * from what Bot Connector answers; the real resolve decides about their access.
 */
export async function seedPeople(
  db: Pool,
  gateway: MockGateway,
  microsoft: FakeMicrosoft,
  apps: Record<OurBot, TeamsApp>
): Promise<People> {
  const withAccess = async () => {
    const person = await personWithUser(db)
    for (const app of Object.values(apps)) {
      await grantDirectAccess(db, gateway, { name: app.name, hostRef: app.host }, person.userId)
    }
    return person
  }
  // Bot Connector is never asked about a linked person, so it does not know this one.
  const allowed = await withAccess()
  await linkPerson(db, allowed, TEAMS_ACTIVITY.tenantId)
  const denied = strangerInTeams()
  microsoft.setMember(denied, 'answers')
  const first = await withAccess()
  microsoft.setMember(first, 'answers')
  const undecided = await withAccess()
  microsoft.setMember(undecided, 'fails')
  return { allowed, denied, first, undecided }
}

/** One message somebody wrote in a Teams channel. */
export type ChannelMessage = {
  id: string
  author: Author
  channelId: string
  rootId: string
  /** In the order they stand in the text, before the body. */
  mentions: readonly Mentionable[]
  body: string
}

export const isThreadReply = (message: ChannelMessage) => message.rootId !== message.id

/** The activity Teams delivers to one of our bots for a channel message. */
export function activityFor(
  message: ChannelMessage,
  app: TeamsApp,
  apps: Record<OurBot, TeamsApp>,
  people: People
): Record<string, unknown> {
  const author = people[message.author]
  const mentioned: Record<Mentionable, { id: string; name: string }> = {
    A: { id: `28:${apps.A.appId}`, name: 'Bot A' },
    B: { id: `28:${apps.B.appId}`, name: 'Bot B' },
    C: { id: `28:${SOMEBODY_ELSES_BOT_ID}`, name: 'Bot C' },
    P: { id: TEAMS_ACTIVITY.personId, name: TEAMS_ACTIVITY.personName },
  }
  const entities = message.mentions.map(who => teamsMention(mentioned[who].id, mentioned[who].name))
  const text = [...entities.map(entity => String(entity.text)), message.body].join(' ').trim()
  const captured = teamsThreadReply({
    id: message.id,
    text,
    entities,
    threadRootId: message.rootId,
  })
  const channelData = captured.channelData as Record<string, unknown>
  return {
    ...captured,
    from: {
      id: author.sender.providerUserId,
      name: 'fixture person',
      aadObjectId: author.directoryUserId,
    },
    recipient: { id: `28:${app.appId}`, name: app.name },
    conversation: {
      ...(captured.conversation as Record<string, unknown>),
      id: `${message.channelId};messageid=${message.rootId}`,
    },
    channelData: {
      ...channelData,
      teamsChannelId: message.channelId,
      channel: { id: message.channelId },
    },
  }
}

// ─── Deliveries and route calls ─────────────────────────────────────────────

export type Statement = 'INSERT' | 'SELECT' | 'UPDATE'
/**
 * Where a route call can be held: before a statement on the participation table, before
 * the check of the sender's access as a whole, before a Graph token or Graph answer, and
 * before its own answer.
 */
export type Gate = Statement | 'ACCESS' | 'TOKEN' | 'GRAPH' | 'ANSWER'
export type Verdict = 'run' | 'fail'

export type RouteBody = {
  channelId: string
  rootId: string
  teamGroupId: string | null
  namesThisBot: boolean
  namesAnotherBot: boolean
  opensThread: boolean
  sender: ThreadSender
}

export type RouteCall = {
  delivery: Delivery
  replica: Replica
  body: RouteBody
  start: number
  /** When the answer was computed; null while the route runs. */
  end: number | null
  status: number | null
  answer: { ok?: boolean; threadState?: ThreadState; error?: string } | null
  /** Statements that committed, in order. */
  statements: Statement[]
  /** Statements the test made fail, in order. */
  failedStatements: Statement[]
  /** Checks of the sender's access that started. */
  accessChecks: number
  /** When the check of the sender's access ran; null without one. */
  accessAt: number | null
  authorRead: AuthorRead
  graphReads: number
  /** True once the reader can see the answer. */
  released: boolean
}

export type Delivery = {
  id: string
  app: TeamsApp
  message: ChannelMessage
  replica: Replica
  routeCalls: RouteCall[]
  /** The reader's answer to Teams; null while it works. */
  status: number | null
  start: number
  end: number | null
}

/**
 * Holds every step of every route call. A delivery is busy while it can still move by
 * itself: it has neither an answer nor a held step. When no delivery is busy the run is
 * quiet, and the only thing that can happen next is the release of one held step, so a
 * sequence of releases fixes the interleaving completely.
 */
export class StepDriver {
  private clock = 0
  private readonly live = new Set<Delivery>()
  private readonly held = new Map<Delivery, { gate: Gate; resolve: (verdict: Verdict) => void }>()
  private watchers: Array<() => void> = []
  /** Gates that never hold. */
  readonly open = new Set<Gate>()

  tick(): number {
    this.clock += 1
    return this.clock
  }

  begin(delivery: Delivery): void {
    this.live.add(delivery)
  }

  changed(): void {
    for (const watcher of [...this.watchers]) watcher()
  }

  private busy(delivery: Delivery): boolean {
    if (this.held.has(delivery)) return false
    return delivery.status === null || delivery.routeCalls.some(call => !call.released)
  }

  hold(delivery: Delivery, gate: Gate): Promise<Verdict> {
    if (this.open.has(gate)) return Promise.resolve('run')
    if (this.held.has(delivery)) {
      throw new Error(`${delivery.id} is held twice: ${this.held.get(delivery)!.gate}, ${gate}`)
    }
    return new Promise(resolve => {
      this.held.set(delivery, { gate, resolve })
      this.changed()
    })
  }

  heldGate(delivery: Delivery): Gate | null {
    return this.held.get(delivery)?.gate ?? null
  }

  /** Held steps in a fixed order, whatever order they arrived in. */
  heldSteps(): Array<{ delivery: Delivery; gate: Gate }> {
    return [...this.held]
      .map(([delivery, { gate }]) => ({ delivery, gate }))
      .sort((a, b) => (a.delivery.id < b.delivery.id ? -1 : 1))
  }

  /** Resolves when no delivery is busy. */
  async quiet(timeoutMs = 15_000): Promise<void> {
    const isQuiet = () => {
      for (const delivery of this.live) {
        if (this.busy(delivery)) return false
        if (!this.held.has(delivery)) this.live.delete(delivery)
      }
      return true
    }
    if (isQuiet()) return
    await new Promise<void>((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer)
        this.watchers = this.watchers.filter(item => item !== watcher)
      }
      const timer = setTimeout(() => {
        stop()
        const busy = [...this.live].filter(delivery => this.busy(delivery)).map(d => d.id)
        reject(new Error(`the run did not get quiet; still busy: ${busy.join(', ')}`))
      }, timeoutMs)
      const watcher = () => {
        if (!isQuiet()) return
        stop()
        resolve()
      }
      this.watchers.push(watcher)
    })
  }

  /** Releases the held step of one delivery and waits until the run is quiet again. */
  async release(delivery: Delivery, verdict: Verdict = 'run'): Promise<Gate> {
    const step = this.held.get(delivery)
    if (!step) throw new Error(`${delivery.id} has no held step`)
    this.held.delete(delivery)
    step.resolve(verdict)
    await this.quiet()
    return step.gate
  }
}

const deliveryContext = new AsyncLocalStorage<Delivery>()
const routeCallContext = new AsyncLocalStorage<RouteCall>()

export const currentRouteCall = () => routeCallContext.getStore()

// ─── Fake Microsoft ─────────────────────────────────────────────────────────

/** What the next Graph read answers instead of the message. */
export type GraphFault = 401 | 403 | 404 | 429 | 500 | 'network_error' | 'unreadable_body'

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

/** Waits for a held step, but not longer than the request's own abort signal allows. */
async function holdUntilAborted(
  driver: StepDriver,
  call: RouteCall,
  gate: Gate,
  signal: AbortSignal | null | undefined
): Promise<Verdict> {
  const verdict = await driver.hold(call.delivery, gate)
  signal?.throwIfAborted()
  return verdict
}

/** A message a bot posted through Bot Connector. */
export type BotPost = {
  appId: string
  channelId: string
  /** The thread the post was sent to; null at the top level of the channel. */
  rootId: string | null
  text: string
}

/**
 * Replaces `fetch` for the reader and control-api, which run in this process. Requests to
 * Microsoft get fake answers, requests to control-api go to the delivery's replica, and
 * the rest goes out unchanged (the fake channel-reader on loopback).
 */
export function installFakeMicrosoft(driver: StepDriver) {
  const realFetch = globalThis.fetch
  // Bot Framework signs with RS256, the only algorithm the reader accepts.
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 })
  /** App id (or null for a person or a system message) that wrote each first post, by root id. */
  const authors = new Map<string, string | null>()
  /** What Bot Connector knows, by directory object id. */
  const members = new Map<string, { person: TeamsPerson; read: 'answers' | 'fails' }>()
  /** The directory object id of each member read, in order. */
  const memberReads: string[] = []
  /** The app each Bot Connector token was issued to. */
  const connectorTokens = new Map<string, string | null>()
  /** Each message a bot posted, in order. */
  const posts: BotPost[] = []
  const graphFaults: GraphFault[] = []
  const unexpected: string[] = []
  /** Hand-offs to channel-reader, and notices the reader asks control-api to post. */
  let sendsInFlight = 0
  let channelReaderPrefix: string | null = null

  async function graph(url: URL, init: RequestInit | undefined): Promise<Response> {
    const call = currentRouteCall()
    if (!call) throw new Error('a Graph read outside a route call')
    call.graphReads += 1
    call.authorRead = 'failed'
    const verdict = await holdUntilAborted(driver, call, 'GRAPH', init?.signal)
    const fault = verdict === 'fail' ? 500 : graphFaults.shift()
    if (fault === 'network_error') throw new TypeError('fetch failed')
    if (fault === 'unreadable_body') return new Response('<html>', { status: 200 })
    if (fault === 403) call.authorRead = 'refused'
    if (fault === 404) call.authorRead = 'answered'
    if (fault !== undefined) return json(fault, { error: { code: `fixture_${fault}` } })
    const [, , , teamGroupId, , channelId, , rootId] = url.pathname
      .split('/')
      .map(part => decodeURIComponent(part))
    if (teamGroupId !== TEAMS_ACTIVITY.teamGroupId || channelId !== call.body.channelId) {
      throw new Error(`a Graph read of another channel: ${url.pathname}`)
    }
    if (!authors.has(rootId!)) throw new Error(`a Graph read of an unknown message: ${rootId}`)
    const appId = authors.get(rootId!)
    call.authorRead = 'answered'
    return json(200, {
      id: rootId,
      from: appId
        ? { application: { id: appId, displayName: 'fixture' }, user: null }
        : { application: null, user: { id: TEAMS_ACTIVITY.senderDirectoryUserId } },
    })
  }

  async function whileInFlight(send: () => Promise<Response>): Promise<Response> {
    sendsInFlight += 1
    try {
      return await send()
    } finally {
      sendsInFlight -= 1
    }
  }

  /** One member of a conversation, as Bot Connector answers it. Never held. */
  function member(url: URL): Response {
    const directoryUserId = decodeURIComponent(url.pathname.split('/').at(-1)!)
    memberReads.push(directoryUserId)
    const known = members.get(directoryUserId)
    if (!known) {
      unexpected.push(`a member read of ${directoryUserId}`)
      return json(404, { error: { code: 'MemberNotFoundInConversation' } })
    }
    if (known.read === 'fails') return json(500, { error: { code: 'ServiceError' } })
    return json(200, {
      id: known.person.sender.providerUserId,
      aadObjectId: directoryUserId,
      tenantId: TEAMS_ACTIVITY.tenantId,
      userPrincipalName: known.person.email,
      email: known.person.email,
      userRole: 'user',
    })
  }

  /** A message a bot posts, as Bot Connector answers it. Never held. */
  function botPost(url: URL, init: RequestInit | undefined): Response {
    const [, conversation] = /\/v3\/conversations\/([^/]+)\//.exec(url.pathname)!
    const token = String(new Headers(init?.headers).get('authorization')).replace(/^Bearer /, '')
    const appId = connectorTokens.get(token)
    if (!appId) {
      unexpected.push('a post without the token of an app')
      return json(401, { error: { code: 'Unauthorized' } })
    }
    const { text } = JSON.parse(String(init?.body)) as { text: string }
    const [channelId, rootId] = decodeURIComponent(conversation!).split(';messageid=')
    posts.push({ appId, channelId: channelId!, rootId: rootId ?? null, text })
    return json(201, { id: randomUUID() })
  }

  function botConnector(url: URL, init: RequestInit | undefined): Response {
    const method = init?.method ?? 'GET'
    if (method === 'GET' && /\/v3\/conversations\/[^/]+\/members\/[^/]+$/.test(url.pathname)) {
      return member(url)
    }
    if (
      method === 'POST' &&
      /\/v3\/conversations\/[^/]+\/activities(\/[^/]+)?$/.test(url.pathname)
    ) {
      return botPost(url, init)
    }
    unexpected.push(`${method} ${url.pathname}`)
    return json(404, { error: { code: 'unexpected_path' } })
  }

  async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === 'login.botframework.com') {
      if (url.toString() === JWKS_URL) {
        const jwk = publicKey.export({ format: 'jwk' })
        return json(200, { keys: [{ ...jwk, kid: SIGNING_KEY_ID, use: 'sig', alg: 'RS256' }] })
      }
      return json(200, { issuer: OPENID_ISSUER, jwks_uri: JWKS_URL })
    }
    if (url.hostname === 'login.microsoftonline.com') {
      const call = currentRouteCall()
      const form = new URLSearchParams(String(init?.body ?? ''))
      const scope = form.get('scope')
      // Part of the access check, which is one held step already.
      if (scope === 'https://api.botframework.com/.default') {
        const token = `fixture-connector-${randomUUID()}`
        connectorTokens.set(token, form.get('client_id'))
        return json(200, { access_token: token, expires_in: 3600 })
      }
      if (!call || scope !== 'https://graph.microsoft.com/.default') {
        unexpected.push(`token request for scope ${scope}`)
        return json(400, { error: 'invalid_scope' })
      }
      const verdict = await holdUntilAborted(driver, call, 'TOKEN', init?.signal)
      if (verdict === 'fail') {
        call.authorRead = 'failed'
        return json(401, { error: 'invalid_client' })
      }
      return json(200, { access_token: `fixture-graph-${randomUUID()}`, expires_in: 3600 })
    }
    if (url.hostname === 'graph.microsoft.com') return graph(url, init)
    if (url.hostname === new URL(TEAMS_ACTIVITY.serviceUrl).hostname) {
      return botConnector(url, init)
    }
    if (url.origin === new URL(CONTROL_API_URL).origin) {
      const delivery = deliveryContext.getStore()
      if (!delivery) throw new Error('a control-api request outside a delivery')
      const headers = new Headers(init?.headers)
      headers.set(DELIVERY_HEADER, delivery.id)
      const send = () =>
        realFetch(`${delivery.replica.baseUrl}${url.pathname}${url.search}`, { ...init, headers })
      return url.pathname.endsWith('/send-message') ? whileInFlight(send) : send()
    }
    if (url.hostname !== '127.0.0.1') {
      unexpected.push(`${init?.method ?? 'GET'} ${url.hostname}`)
      return json(500, { error: 'unexpected_host' })
    }
    if (channelReaderPrefix !== null && url.toString().startsWith(channelReaderPrefix)) {
      return whileInFlight(() => realFetch(input, init))
    }
    return realFetch(input, init)
  }

  globalThis.fetch = fakeFetch as typeof fetch

  return {
    realFetch,
    unexpected,
    graphFaults,
    memberReads,
    posts,
    /** Makes the person a member Bot Connector answers for, or fails to. */
    setMember(person: TeamsPerson, read: 'answers' | 'fails') {
      members.set(person.directoryUserId, { person, read })
    },
    /** Says who wrote the first post of a thread; null is a person or a system message. */
    setAuthor(rootId: string, appId: string | null) {
      authors.set(rootId, appId)
    },
    trackHandoffsTo(prefix: string) {
      channelReaderPrefix = prefix
    },
    /** Waits until the hand-offs and notices of every answered delivery have ended. */
    async sendsSettled() {
      // The reader starts them in the turn in which it answers Teams, so they are in flight by now.
      for (let idle = 0; idle < 3; ) {
        await new Promise(resolve => setImmediate(resolve))
        idle = sendsInFlight === 0 ? idle + 1 : 0
      }
    },
    /** The Authorization header Microsoft sends with an activity for `appId`. */
    authorization(appId: string): string {
      const now = Math.floor(Date.now() / 1000)
      const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
      const unsigned = `${part({ alg: 'RS256', typ: 'JWT', kid: SIGNING_KEY_ID })}.${part({
        iss: OPENID_ISSUER,
        aud: appId,
        serviceurl: TEAMS_ACTIVITY.serviceUrl,
        nbf: now - 10,
        exp: now + 600,
      })}`
      const signature = createSign('RSA-SHA256').update(unsigned).sign(privateKey, 'base64url')
      return `${'Bea' + 'rer'} ${unsigned}.${signature}`
    },
    restore() {
      globalThis.fetch = realFetch
    },
  }
}

export type FakeMicrosoft = ReturnType<typeof installFakeMicrosoft>

// ─── Replicas and readers ───────────────────────────────────────────────────

export function loopbackUrl(server: http.Server): string {
  const url = new URL('http://127.0.0.1')
  url.port = String((server.address() as AddressInfo).port)
  return url.toString().replace(/\/$/, '')
}

async function listen(server: http.Server): Promise<string> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return loopbackUrl(server)
}

async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
}

/** Starts control-api with nothing in front of it, for calls outside a delivery. */
export async function startControlApi(
  gateway: MockGateway
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(createApp(gateway as never))
  return { baseUrl: await listen(server), close: () => closeServer(server) }
}

/** One control-api process: its own app, so its own memories. */
export type Replica = { id: number; baseUrl: string; close: () => Promise<void> }

let replicaCounter = 0

/**
 * Starts a control-api replica. A layer in front of the app records each call of the
 * participation route and holds its answer.
 */
export async function startReplica(
  gateway: MockGateway,
  driver: StepDriver,
  deliveries: ReadonlyMap<string, Delivery>
): Promise<Replica> {
  replicaCounter += 1
  const replica: Replica = { id: replicaCounter, baseUrl: '', close: async () => undefined }
  const inner = createApp(gateway as never)
  const outer = express()
  outer.use(express.json({ limit: '1mb' }))
  outer.use((req, res, next) => {
    if (!req.path.endsWith('/thread-participation')) return next()
    const delivery = deliveries.get(String(req.headers[DELIVERY_HEADER]))
    if (!delivery) throw new Error('a participation call without a delivery')
    const call: RouteCall = {
      delivery,
      replica,
      body: req.body as RouteBody,
      start: driver.tick(),
      end: null,
      status: null,
      answer: null,
      statements: [],
      failedStatements: [],
      accessChecks: 0,
      accessAt: null,
      authorRead: 'not_read',
      graphReads: 0,
      released: false,
    }
    delivery.routeCalls.push(call)
    const send = res.json.bind(res)
    res.json = (body: unknown) => {
      call.end = driver.tick()
      call.status = res.statusCode
      call.answer = body as RouteCall['answer']
      void driver.hold(delivery, 'ANSWER').then(() => {
        send(body)
        call.released = true
        driver.changed()
      })
      return res
    }
    routeCallContext.run(call, next)
  })
  outer.use(inner)
  const server = http.createServer(outer)
  replica.baseUrl = await listen(server)
  replica.close = () => closeServer(server)
  return replica
}

export type Reader = { baseUrl: string; close: () => Promise<void> }

/** The reader's `createServer`, from a fresh module instance: one reader process. */
type CreateReader = (cfg: never) => http.Server

/** The configuration of a reader; `never`, as the reader's own type is not imported here. */
export function readerConfig(params: {
  controlApiBaseUrl: string
  channelReaderUrlTemplate: string
  controlApiTimeoutMs: number
}): never {
  return {
    port: 0,
    mcpHostBaseUrl: '',
    mcpHostRef: '',
    mcpHostTargets: [],
    enabledMedia: new Set(['teams']),
    mcpHostTimeoutMs: 5000,
    mcpHostMessageTimeoutMs: 120_000,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 100_000,
    controlApiToken: READER_TOKEN,
    channelReaderHandoffToken: READER_TOKEN,
    channelReaderHandoffTimeoutMs: 20_000,
    ...params,
  } as never
}

/** Starts a reader whose control-api calls carry the delivery they belong to. */
export async function startReader(
  createReader: CreateReader,
  deliveries: ReadonlyMap<string, Delivery>,
  channelReaderUrlTemplate: string,
  controlApiTimeoutMs = 20_000
): Promise<Reader> {
  const reader = createReader(
    readerConfig({
      controlApiBaseUrl: CONTROL_API_URL,
      channelReaderUrlTemplate,
      controlApiTimeoutMs,
    })
  )
  const front = http.createServer((req, res) => {
    const delivery = deliveries.get(String(req.headers[DELIVERY_HEADER]))
    if (!delivery) throw new Error('a webhook request without a delivery')
    deliveryContext.run(delivery, () => reader.emit('request', req, res))
  })
  const baseUrl = await listen(front)
  return { baseUrl, close: () => closeServer(front) }
}

/** Posts one activity to the reader, as Microsoft does, and records the answer. */
export function postActivity(params: {
  driver: StepDriver
  microsoft: FakeMicrosoft
  reader: Reader
  delivery: Delivery
  activity: Record<string, unknown>
}): void {
  const { driver, microsoft, reader, delivery, activity } = params
  driver.begin(delivery)
  const finish = (status: number) => {
    delivery.status = status
    delivery.end = driver.tick()
    driver.changed()
  }
  microsoft
    .realFetch(`${reader.baseUrl}/webhooks/teams/${encodeURIComponent(delivery.app.targetId)}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: microsoft.authorization(delivery.app.appId),
        [DELIVERY_HEADER]: delivery.id,
      },
      body: JSON.stringify(activity),
    })
    .then(async response => {
      await response.arrayBuffer()
      finish(response.status)
    })
    // The checks refuse a delivery without an HTTP answer: 0 is no status.
    .catch(() => finish(0))
}
