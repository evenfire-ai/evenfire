// Fake control-api and channel-reader HTTP servers for reader tests that run the real
// clients. Both listen on loopback ports chosen at run time.
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export type FakeSlackTarget = {
  targetId: string
  hostRef: string
  namespace: string
  name: string
  botUserId: string
  providerWorkspaceId: string
  replyOnlyWhenMentioned: boolean
  replyInThreads?: boolean
}

export type FakeTeamsTarget = {
  targetId: string
  hostRef: string
  namespace: string
  name: string
  providerWorkspaceId: string
  replyOnlyWhenMentioned: boolean
  appId: string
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

/**
 * control-api's verify-signature 200 body for a target. It carries the bot user id only
 * for a request with `botIdentity: 'required'`, as control-api answers.
 */
export function slackVerifySuccessBody(
  target: FakeSlackTarget,
  botIdentity: 'required' | 'not_required'
): Record<string, unknown> {
  return {
    ok: true,
    hostRef: target.hostRef,
    communicationChannelRef: `${target.namespace}/${target.name}`,
    providerWorkspaceId: target.providerWorkspaceId,
    replyOnlyWhenMentioned: target.replyOnlyWhenMentioned,
    replyInThreads: target.replyInThreads === true,
    channelName: target.name,
    channelNamespace: target.namespace,
    ...(botIdentity === 'required' ? { botUserId: target.botUserId } : {}),
  }
}

/** One verify-signature request as the fake received it. */
export type RecordedSlackVerify = {
  targetId: string
  /** The body's `botIdentity`; `undefined` when the request did not send it. */
  botIdentity: unknown
  timestamp: unknown
  signature: unknown
}

export type FakeControlApi = {
  baseUrl: string
  /** Target ids, one per verify-signature request, in arrival order. */
  slackVerifyCalls: string[]
  /** The verify-signature requests, in arrival order. */
  slackVerifyRequests: RecordedSlackVerify[]
  teamsResolveCalls: string[]
  /** Replaces the verify-signature answer for one target, whatever the request asks. */
  setSlackVerifyResponse(targetId: string, response: FakeResponse): void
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
  /** Replaces the Teams resolve answer for one target. */
  setTeamsResolveResponse(targetId: string, response: FakeResponse): void
  close(): Promise<void>
}

export async function startFakeControlApi(params: {
  slackTargets: FakeSlackTarget[]
  teamsTargets?: FakeTeamsTarget[]
}): Promise<FakeControlApi> {
  const slackTargets = new Map(params.slackTargets.map(target => [target.targetId, target]))
  const teamsTargets = new Map((params.teamsTargets ?? []).map(target => [target.targetId, target]))
  const slackOverrides = new Map<string, FakeResponse>()
  const slackIdentityOverrides = new Map<string, FakeResponse>()
  const teamsOverrides = new Map<string, FakeResponse>()
  const slackVerifyCalls: string[] = []
  const slackVerifyRequests: RecordedSlackVerify[] = []
  const teamsResolveCalls: string[] = []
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
        timestamp: body.timestamp,
        signature: body.signature,
      })
      if (gate) await gate(targetId)
      // control-api's order: the target, then the request fields (an empty timestamp or
      // signature, an unknown botIdentity; absent means not_required), then the
      // signature, then the identity, for `required` only.
      const target = slackTargets.get(targetId)
      if (!target) return send(res, { status: 404, body: { error: 'slack_target_not_found' } })
      const botIdentity = body.botIdentity === undefined ? 'not_required' : body.botIdentity
      if (
        !String(body.timestamp || '').trim() ||
        !String(body.signature || '').trim() ||
        (botIdentity !== 'required' && botIdentity !== 'not_required')
      ) {
        return send(res, { status: 400, body: { error: 'invalid_signature_payload' } })
      }
      const override = slackOverrides.get(targetId)
      if (override) return send(res, override)
      const identityOverride = slackIdentityOverrides.get(targetId)
      if (botIdentity === 'required' && identityOverride) return send(res, identityOverride)
      return send(res, { status: 200, body: slackVerifySuccessBody(target, botIdentity) })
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
          replyOnlyWhenMentioned: target.replyOnlyWhenMentioned,
          channelName: target.name,
          channelNamespace: target.namespace,
        },
      })
    }
    return send(res, { status: 404, body: { error: 'not_found' } })
  })

  const baseUrl = await listen(server)
  return {
    baseUrl,
    slackVerifyCalls,
    slackVerifyRequests,
    teamsResolveCalls,
    setSlackVerifyResponse(targetId, response) {
      slackOverrides.set(targetId, response)
    },
    setSlackIdentityResponse(targetId, response) {
      slackIdentityOverrides.set(targetId, response)
    },
    setSlackVerifyGate(next) {
      gate = next
    },
    setTeamsResolveResponse(targetId, response) {
      teamsOverrides.set(targetId, response)
    },
    close: () => close(server),
  }
}

export type FakeChannelReader = {
  /** The reader's `channelReaderUrlTemplate`: the `{host}` placeholder becomes the first path segment. */
  urlTemplate: string
  handoffs: RecordedHandoff[]
  close(): Promise<void>
}

export async function startFakeChannelReader(): Promise<FakeChannelReader> {
  const handoffs: RecordedHandoff[] = []
  const server = http.createServer(async (req, res) => {
    const segments = new URL(req.url || '/', 'http://channel-reader.local').pathname
      .split('/')
      .filter(Boolean)
    const body = await readJson(req)
    handoffs.push({
      host: segments[0] ?? '',
      path: `/${segments.slice(1).join('/')}`,
      authorization: String(req.headers.authorization || ''),
      body,
    })
    send(res, { status: 200, body: { ok: true } })
  })
  const baseUrl = await listen(server)
  return {
    urlTemplate: `${baseUrl}/{host}`,
    handoffs,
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
