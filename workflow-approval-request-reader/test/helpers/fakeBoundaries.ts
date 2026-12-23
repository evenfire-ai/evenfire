// Fake control-api and channel-reader HTTP servers for reader tests that run the real
// clients. Both listen on loopback ports chosen at run time.
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export type FakeThreadState = 'none' | 'sole' | 'shared'

export type FakeSlackTarget = {
  targetId: string
  hostRef: string
  namespace: string
  name: string
  botUserId: string
  providerWorkspaceId: string
  /**
   * The stored option control-api still sends for one release; the reader does not
   * read it. Absent means unset: the answer carries no such key.
   */
  replyOnlyWhenMentioned?: boolean
  replyInThreads?: boolean
  /**
   * The bot's thread state control-api answers to a request that sends `opensThread`;
   * `none` when absent (no participation row), as for a thread the bot was never
   * addressed in. `omitted` answers without the field, as a control-api older than the
   * reader does.
   */
  threadState?: FakeThreadState | 'omitted'
}

export type FakeTeamsTarget = {
  targetId: string
  hostRef: string
  namespace: string
  name: string
  providerWorkspaceId: string
  /** The stored option control-api still sends; absent means unset. */
  replyOnlyWhenMentioned?: boolean
  appId: string
  /** The thread state the participation route answers; `none` when absent. */
  threadState?: FakeThreadState
}

export type FakeResponse = { status: number; body: unknown }

export type RecordedHandoff = {
  /** The `{host}` segment the reader filled into the URL template. */
  host: string
  path: string
  authorization: string
  body: Record<string, unknown>
}

function loopbackBaseUrl(server: http.Server): string {
  const { port } = server.address() as AddressInfo
  const url = new URL('http://127.0.0.1')
  url.port = String(port)
  return url.toString().replace(/\/+$/, '')
}

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return loopbackBaseUrl(server)
}

async function close(server: http.Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) =>
    server.close(err => (err ? reject(err) : resolve()))
  )
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}

function send(res: http.ServerResponse, response: FakeResponse): void {
  res.statusCode = response.status
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(response.body))
}

const SLACK_VERIFY_RE =
  /^\/api\/v1\/internal\/workflow-approval-reader\/slack-targets\/([^/]+)\/verify-signature$/
const TEAMS_RESOLVE_RE = /^\/api\/v1\/internal\/workflow-approval-reader\/teams-targets\/([^/]+)\/resolve$/
const TEAMS_THREAD_RE =
  /^\/api\/v1\/internal\/workflow-approval-reader\/teams-targets\/([^/]+)\/thread-participation$/
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TEAMS_THREAD_KEYS = [
  'channelId',
  'namesAnotherBot',
  'namesThisBot',
  'opensThread',
  'rootId',
  'sender',
  'teamGroupId',
]
const TEAMS_SENDER_KEYS = [
  'providerChannelId',
  'providerDirectoryUserId',
  'providerUserId',
  'serviceUrl',
]

function isBoundedString(value: unknown, maxChars: number): boolean {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxChars
}

/** `.` and `..` would move the path of the Graph request control-api builds from the id. */
function isPathId(value: unknown, maxChars: number): boolean {
  return isBoundedString(value, maxChars) && value !== '.' && value !== '..'
}

function isTeamsSender(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const sender = value as Record<string, unknown>
  return (
    Object.keys(sender).sort().join() === TEAMS_SENDER_KEYS.join() &&
    isBoundedString(sender.providerUserId, 256) &&
    (sender.providerDirectoryUserId === null ||
      (typeof sender.providerDirectoryUserId === 'string' &&
        GUID_RE.test(sender.providerDirectoryUserId))) &&
    isBoundedString(sender.providerChannelId, 256) &&
    isBoundedString(sender.serviceUrl, 2048)
  )
}

/** The body control-api's thread-participation route accepts; anything else is a 400. */
function isTeamsThreadBody(body: Record<string, unknown>): boolean {
  return (
    Object.keys(body).sort().join() === TEAMS_THREAD_KEYS.join() &&
    isPathId(body.channelId, 256) &&
    isPathId(body.rootId, 128) &&
    (body.teamGroupId === null ||
      (typeof body.teamGroupId === 'string' && GUID_RE.test(body.teamGroupId))) &&
    typeof body.namesThisBot === 'boolean' &&
    typeof body.namesAnotherBot === 'boolean' &&
    typeof body.opensThread === 'boolean' &&
    isTeamsSender(body.sender)
  )
}

const SEND_MESSAGE_RE =
  /^\/api\/v1\/internal\/workflow-approval-reader\/(slack|teams)-targets\/([^/]+)\/send-message$/

/**
 * control-api's verify-signature 200 body for a target. It carries the bot user id only
 * for a request with `botIdentity: 'required'`, and the thread state only for a request
 * that sent `opensThread`, as control-api answers. The stored option is sent when it is
 * set.
 */
export function slackVerifySuccessBody(
  target: FakeSlackTarget,
  botIdentity: 'required' | 'not_required',
  opensThreadSent = false
): Record<string, unknown> {
  return {
    ok: true,
    hostRef: target.hostRef,
    communicationChannelRef: `${target.namespace}/${target.name}`,
    providerWorkspaceId: target.providerWorkspaceId,
    ...(target.replyOnlyWhenMentioned === undefined
      ? {}
      : { replyOnlyWhenMentioned: target.replyOnlyWhenMentioned }),
    replyInThreads: target.replyInThreads === true,
    channelName: target.name,
    channelNamespace: target.namespace,
    ...(botIdentity === 'required' ? { botUserId: target.botUserId } : {}),
    ...(opensThreadSent && target.threadState !== 'omitted'
      ? { threadState: target.threadState ?? 'none' }
      : {}),
  }
}

/** One verify-signature request as the fake received it. */
export type RecordedSlackVerify = {
  targetId: string
  /** The body's `botIdentity`; `undefined` when the request did not send it. */
  botIdentity: unknown
  /** The body's `opensThread`; `undefined` when the request did not send it. */
  opensThread: unknown
  timestamp: unknown
  signature: unknown
}

/** One send-message request as the fake received it. */
export type RecordedSend = {
  provider: string
  targetId: string
  body: Record<string, unknown>
}

/** One thread-participation request as the fake received it. */
export type RecordedTeamsThread = {
  targetId: string
  serviceToken: unknown
  body: Record<string, unknown>
}

export type FakeControlApi = {
  baseUrl: string
  /** The thread-participation requests, in arrival order. */
  teamsThreadRequests: RecordedTeamsThread[]
  /** Sets the thread state answered for one Teams target from now on. */
  setTeamsThreadState(targetId: string, threadState: FakeThreadState): void
  /**
   * Replaces the thread-participation answer for one target; `never` holds the request
   * open without an answer, and `null` restores control-api's answer.
   */
  setTeamsThreadResponse(targetId: string, response: FakeResponse | 'never' | null): void
  /** Holds every thread-participation answer until the returned promise settles. */
  setTeamsThreadGate(gate: ((targetId: string) => Promise<unknown>) | null): void
  /** Target ids, one per verify-signature request, in arrival order. */
  slackVerifyCalls: string[]
  /** The verify-signature requests, in arrival order. */
  slackVerifyRequests: RecordedSlackVerify[]
  teamsResolveCalls: string[]
  /** The send-message requests for both providers, in arrival order. */
  sends: RecordedSend[]
  /**
   * Replaces the verify-signature answer for one target, whatever the request asks;
   * `null` restores control-api's answer.
   */
  setSlackVerifyResponse(targetId: string, response: FakeResponse | null): void
  /**
   * Replaces the answer for one target to requests with `botIdentity: 'required'` only,
   * as control-api answers when it cannot read the bot's identity (409 without a bot
   * token, 502 when `auth.test` fails). A `not_required` request still gets the 200.
   */
  setSlackIdentityResponse(targetId: string, response: FakeResponse): void
  /**
   * Holds every verify-signature answer until the returned promise settles. The test
   * decides when each request resumes.
   */
  setSlackVerifyGate(gate: ((targetId: string) => Promise<unknown>) | null): void
  /** Sets the thread state answered for one target from now on. */
  setSlackThreadState(targetId: string, threadState: FakeThreadState): void
  /**
   * Replaces the send-message answer of both providers; a promise holds the answer until it
   * settles, and `null` restores the 200.
   */
  setSendResponder(responder: (() => FakeResponse | Promise<FakeResponse>) | null): void
  /** Replaces the Teams resolve answer for one target. */
  setTeamsResolveResponse(targetId: string, response: FakeResponse): void
  close(): Promise<void>
}

export async function startFakeControlApi(params: {
  slackTargets: FakeSlackTarget[]
  teamsTargets?: FakeTeamsTarget[]
}): Promise<FakeControlApi> {
  const slackTargets = new Map<string, FakeSlackTarget>(
    params.slackTargets.map(target => [target.targetId, { ...target }])
  )
  const teamsTargets = new Map<string, FakeTeamsTarget>(
    (params.teamsTargets ?? []).map(target => [target.targetId, { ...target }])
  )
  const teamsThreadRequests: RecordedTeamsThread[] = []
  const teamsThreadOverrides = new Map<string, FakeResponse | 'never'>()
  let teamsThreadGate: ((targetId: string) => Promise<unknown>) | null = null
  const slackOverrides = new Map<string, FakeResponse>()
  const slackIdentityOverrides = new Map<string, FakeResponse>()
  const teamsOverrides = new Map<string, FakeResponse>()
  const slackVerifyCalls: string[] = []
  const slackVerifyRequests: RecordedSlackVerify[] = []
  const teamsResolveCalls: string[] = []
  const sends: RecordedSend[] = []
  let sendResponder: (() => FakeResponse | Promise<FakeResponse>) | null = null
  let gate: ((targetId: string) => Promise<unknown>) | null = null

  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url || '/', 'http://control-api.local').pathname
    const slackMatch = SLACK_VERIFY_RE.exec(path)
    if (req.method === 'POST' && slackMatch) {
      const targetId = decodeURIComponent(slackMatch[1])
      const body = await readJson(req)
      slackVerifyCalls.push(targetId)
      slackVerifyRequests.push({
        targetId,
        botIdentity: body.botIdentity,
        opensThread: body.opensThread,
        timestamp: body.timestamp,
        signature: body.signature,
      })
      if (gate) await gate(targetId)
      // control-api's order: the request fields (an empty timestamp or signature, an
      // unknown botIdentity, an `opensThread` that is present and not a boolean; absent
      // botIdentity means not_required), then the timestamp's freshness
      // (not finite, or more than 300 s from now), both before any read; then the target,
      // then the signature, then the identity, for `required` only.
      const botIdentity = body.botIdentity === undefined ? 'not_required' : body.botIdentity
      const timestamp = String(body.timestamp || '').trim()
      if (
        !timestamp ||
        !String(body.signature || '').trim() ||
        (botIdentity !== 'required' && botIdentity !== 'not_required') ||
        (body.opensThread !== undefined && typeof body.opensThread !== 'boolean')
      ) {
        return send(res, { status: 400, body: { error: 'invalid_signature_payload' } })
      }
      const requestTime = Number(timestamp)
      if (!Number.isFinite(requestTime) || Math.abs(Date.now() / 1000 - requestTime) > 300) {
        return send(res, { status: 401, body: { error: 'invalid_provider_signature' } })
      }
      const target = slackTargets.get(targetId)
      if (!target) return send(res, { status: 404, body: { error: 'slack_target_not_found' } })
      const override = slackOverrides.get(targetId)
      if (override) return send(res, override)
      const identityOverride = slackIdentityOverrides.get(targetId)
      if (botIdentity === 'required' && identityOverride) return send(res, identityOverride)
      return send(res, {
        status: 200,
        body: slackVerifySuccessBody(target, botIdentity, body.opensThread !== undefined),
      })
    }
    const teamsMatch = TEAMS_RESOLVE_RE.exec(path)
    if (req.method === 'GET' && teamsMatch) {
      const targetId = decodeURIComponent(teamsMatch[1])
      teamsResolveCalls.push(targetId)
      const target = teamsTargets.get(targetId)
      if (!target) return send(res, { status: 404, body: { error: 'teams_target_not_found' } })
      const override = teamsOverrides.get(targetId)
      if (override) return send(res, override)
      return send(res, {
        status: 200,
        body: {
          ok: true,
          hostRef: target.hostRef,
          communicationChannelRef: `${target.namespace}/${target.name}`,
          providerWorkspaceId: target.providerWorkspaceId,
          tenantId: target.providerWorkspaceId,
          appId: target.appId,
          ...(target.replyOnlyWhenMentioned === undefined
            ? {}
            : { replyOnlyWhenMentioned: target.replyOnlyWhenMentioned }),
          channelName: target.name,
          channelNamespace: target.namespace,
        },
      })
    }
    const threadMatch = TEAMS_THREAD_RE.exec(path)
    if (req.method === 'POST' && threadMatch) {
      const targetId = decodeURIComponent(threadMatch[1])
      const body = await readJson(req)
      teamsThreadRequests.push({ targetId, serviceToken: req.headers['x-service-token'], body })
      if (teamsThreadGate) await teamsThreadGate(targetId)
      if (!isTeamsThreadBody(body)) {
        return send(res, { status: 400, body: { error: 'invalid_teams_thread_message' } })
      }
      const override = teamsThreadOverrides.get(targetId)
      if (override === 'never') return
      if (override) return send(res, override)
      const target = teamsTargets.get(targetId)
      if (!target) {
        throw new Error('fake control-api: thread question for a Teams target no test registered')
      }
      return send(res, {
        status: 200,
        body: { ok: true, threadState: target.threadState ?? 'none' },
      })
    }
    const sendMatch = SEND_MESSAGE_RE.exec(path)
    if (req.method === 'POST' && sendMatch) {
      sends.push({
        provider: sendMatch[1],
        targetId: decodeURIComponent(sendMatch[2]),
        body: await readJson(req),
      })
      return send(res, sendResponder ? await sendResponder() : { status: 200, body: { ok: true } })
    }
    return send(res, { status: 404, body: { error: 'not_found' } })
  })

  const baseUrl = await listen(server)
  return {
    baseUrl,
    slackVerifyCalls,
    slackVerifyRequests,
    teamsResolveCalls,
    sends,
    teamsThreadRequests,
    setTeamsThreadState(targetId, threadState) {
      const target = teamsTargets.get(targetId)
      if (!target) throw new Error(`fake control-api has no Teams target ${targetId}`)
      target.threadState = threadState
    },
    setTeamsThreadResponse(targetId, response) {
      if (response === null) teamsThreadOverrides.delete(targetId)
      else teamsThreadOverrides.set(targetId, response)
    },
    setTeamsThreadGate(next) {
      teamsThreadGate = next
    },
    setSlackVerifyResponse(targetId, response) {
      if (response === null) slackOverrides.delete(targetId)
      else slackOverrides.set(targetId, response)
    },
    setSlackIdentityResponse(targetId, response) {
      slackIdentityOverrides.set(targetId, response)
    },
    setSlackVerifyGate(next) {
      gate = next
    },
    setSlackThreadState(targetId, threadState) {
      const target = slackTargets.get(targetId)
      if (!target) throw new Error(`fake control-api has no Slack target ${targetId}`)
      target.threadState = threadState
    },
    setSendResponder(next) {
      sendResponder = next
    },
    setTeamsResolveResponse(targetId, response) {
      teamsOverrides.set(targetId, response)
    },
    close: () => close(server),
  }
}

/** What the fake channel-reader does with one hand-off: answer it, or drop the connection. */
export type FakeChannelReaderAnswer = FakeResponse | 'destroy'

/**
 * Decides the answer to one hand-off, by its index in `handoffs`. A promise holds the
 * answer until it settles.
 */
export type FakeChannelReaderResponder = (
  handoff: RecordedHandoff,
  index: number
) => FakeChannelReaderAnswer | Promise<FakeChannelReaderAnswer>

/**
 * How the fake ended one hand-off, and when (`Date.now()`): the status it answered,
 * `destroyed` when it dropped the connection, or `aborted` when the reader closed the
 * request before the answer.
 */
export type FakeChannelReaderEnding = {
  index: number
  ending: number | 'destroyed' | 'aborted'
  at: number
}

export type FakeChannelReader = {
  /** The reader's `channelReaderUrlTemplate`: the `{host}` placeholder becomes the first path segment. */
  urlTemplate: string
  handoffs: RecordedHandoff[]
  /** One entry per ended hand-off, in the order they ended. */
  endings: FakeChannelReaderEnding[]
  /** Replaces the answer to later hand-offs; `null` answers `200 {ok: true}` at once. */
  setResponder(responder: FakeChannelReaderResponder | null): void
  close(): Promise<void>
}

export async function startFakeChannelReader(): Promise<FakeChannelReader> {
  const handoffs: RecordedHandoff[] = []
  const endings: FakeChannelReaderEnding[] = []
  let responder: FakeChannelReaderResponder | null = null
  const server = http.createServer(async (req, res) => {
    const segments = new URL(req.url || '/', 'http://channel-reader.local').pathname
      .split('/')
      .filter(Boolean)
    const body = await readJson(req)
    const index = handoffs.length
    const handoff: RecordedHandoff = {
      host: segments[0] ?? '',
      path: `/${segments.slice(1).join('/')}`,
      authorization: String(req.headers.authorization || ''),
      body,
    }
    handoffs.push(handoff)
    let ended = false
    res.on('close', () => {
      if (ended) return
      ended = true
      endings.push({ index, ending: 'aborted', at: Date.now() })
    })
    const answer: FakeChannelReaderAnswer = responder
      ? await responder(handoff, index)
      : { status: 200, body: { ok: true } }
    if (ended) return
    ended = true
    if (answer === 'destroy') {
      endings.push({ index, ending: 'destroyed', at: Date.now() })
      req.socket.destroy()
      return
    }
    endings.push({ index, ending: answer.status, at: Date.now() })
    send(res, answer)
  })
  const baseUrl = await listen(server)
  return {
    urlTemplate: `${baseUrl}/{host}`,
    handoffs,
    endings,
    setResponder(next) {
      responder = next
    },
    close: () => close(server),
  }
}

/** Waits until `count` hand-offs arrived, then gives late ones a moment to show up. */
export async function waitForHandoffs(
  channelReader: FakeChannelReader,
  count: number
): Promise<RecordedHandoff[]> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (channelReader.handoffs.length >= count) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  if (channelReader.handoffs.length < count) {
    throw new Error(
      `Timed out waiting for ${count} hand-off(s); received ${channelReader.handoffs.length}`
    )
  }
  await new Promise(resolve => setTimeout(resolve, 20))
  return channelReader.handoffs
}
