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

/** control-api's verify-signature 200 body for a target, with the bot user id. */
export function slackVerifySuccessBody(target: FakeSlackTarget): Record<string, unknown> {
  return {
    ok: true,
    hostRef: target.hostRef,
    communicationChannelRef: `${target.namespace}/${target.name}`,
    providerWorkspaceId: target.providerWorkspaceId,
    replyOnlyWhenMentioned: target.replyOnlyWhenMentioned,
    replyInThreads: target.replyInThreads === true,
    channelName: target.name,
    channelNamespace: target.namespace,
    botUserId: target.botUserId,
  }
}

export type FakeControlApi = {
  baseUrl: string
  /** Target ids, one per verify-signature request, in arrival order. */
  slackVerifyCalls: string[]
  teamsResolveCalls: string[]
  /** Replaces the verify-signature answer for one target. */
  setSlackVerifyResponse(targetId: string, response: FakeResponse): void
  /**
   * Holds every verify-signature answer until the returned promise settles. The test
   * decides when each request resumes.
   */
  setSlackVerifyGate(gate: ((targetId: string) => Promise<unknown>) | null): void
  close(): Promise<void>
}

export async function startFakeControlApi(params: {
  slackTargets: FakeSlackTarget[]
  teamsTargets?: FakeTeamsTarget[]
}): Promise<FakeControlApi> {
  const slackTargets = new Map(params.slackTargets.map(target => [target.targetId, target]))
  const teamsTargets = new Map((params.teamsTargets ?? []).map(target => [target.targetId, target]))
  const slackOverrides = new Map<string, FakeResponse>()
  const slackVerifyCalls: string[] = []
  const teamsResolveCalls: string[] = []
  let gate: ((targetId: string) => Promise<unknown>) | null = null

  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url || '/', 'http://control-api.local').pathname
    const slackMatch = SLACK_VERIFY_RE.exec(path)
    if (req.method === 'POST' && slackMatch) {
      const targetId = decodeURIComponent(slackMatch[1])
      await readJson(req)
      slackVerifyCalls.push(targetId)
      if (gate) await gate(targetId)
      const override = slackOverrides.get(targetId)
      if (override) return send(res, override)
      const target = slackTargets.get(targetId)
      if (!target) return send(res, { status: 404, body: { error: 'slack_target_not_found' } })
      return send(res, { status: 200, body: slackVerifySuccessBody(target) })
    }
    const teamsMatch = TEAMS_RESOLVE_RE.exec(path)
    if (req.method === 'GET' && teamsMatch) {
      const targetId = decodeURIComponent(teamsMatch[1])
      teamsResolveCalls.push(targetId)
      const target = teamsTargets.get(targetId)
      if (!target) return send(res, { status: 404, body: { error: 'teams_target_not_found' } })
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
    teamsResolveCalls,
    setSlackVerifyResponse(targetId, response) {
      slackOverrides.set(targetId, response)
    },
    setSlackVerifyGate(next) {
      gate = next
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
