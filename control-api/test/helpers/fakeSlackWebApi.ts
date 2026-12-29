import { once } from 'node:events'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * A fake Slack Web API for the verify route's thread participation: `auth.test`
 * per bot token and `users.info` per bot token and user. Tests point
 * `config.workflowApprovalSlackApiRoot` at `baseUrl`. Every request is recorded
 * with its method, token and `user` parameter.
 */
export type FakeUsersInfoAnswer =
  /** 200 with `ok: true` and the user's `is_bot`, after `delayMs` when set. */
  | { kind: 'user'; isBot: boolean; delayMs?: number }
  /** 200 with `ok: false` and Slack's `error`. */
  | { kind: 'error'; error: string }
  /** A non-2xx status. */
  | { kind: 'status'; status: number }
  /** The connection is destroyed before an answer: `fetch` throws. */
  | { kind: 'destroy' }

export type FakeSlackRequest = { method: string; token: string; user: string | null }

export type FakeSlackWebApi = {
  baseUrl: string
  requests: FakeSlackRequest[]
  botIdentity(token: string, teamId: string, userId: string): void
  authTestError(token: string, error: string): void
  user(token: string, userId: string, answer: FakeUsersInfoAnswer): void
  usersInfoCalls(userId?: string): FakeSlackRequest[]
  authTestCalls(): FakeSlackRequest[]
  reset(): void
  close(): Promise<void>
}

export async function startFakeSlackWebApi(): Promise<FakeSlackWebApi> {
  const identities = new Map<string, { teamId: string; userId: string } | { error: string }>()
  const users = new Map<string, FakeUsersInfoAnswer>()
  const requests: FakeSlackRequest[] = []
  const timers = new Set<NodeJS.Timeout>()

  function json(res: ServerResponse, status: number, value: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  }

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '')
    const url = new URL(req.url ?? '/', 'http://fake.invalid')
    const method = url.pathname.split('/').pop() ?? ''
    const user = url.searchParams.get('user')
    requests.push({ method, token, user })
    req.resume()
    if (method === 'auth.test') {
      const identity = identities.get(token)
      if (!identity) return json(res, 418, {})
      if ('error' in identity) return json(res, 200, { ok: false, error: identity.error })
      return json(res, 200, {
        ok: true,
        team_id: identity.teamId,
        user_id: identity.userId,
        bot_id: 'B0FIXTURE01',
      })
    }
    if (method === 'users.info') {
      const answer = users.get(`${token}:${user}`)
      // An unconfigured user is a test mistake: a status no assertion expects.
      if (!answer) return json(res, 418, {})
      if (answer.kind === 'destroy') {
        res.socket?.destroy()
        return
      }
      if (answer.kind === 'status') return json(res, answer.status, { ok: false })
      if (answer.kind === 'error') return json(res, 200, { ok: false, error: answer.error })
      const send = () =>
        json(res, 200, {
          ok: true,
          user: { id: user, team_id: 'T0FIXTURE01', is_bot: answer.isBot, deleted: false },
        })
      if (!answer.delayMs) return send()
      const timer = setTimeout(() => {
        timers.delete(timer)
        if (!res.destroyed && !res.writableEnded) send()
      }, answer.delayMs)
      timers.add(timer)
      return
    }
    json(res, 404, {})
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port

  return {
    baseUrl: `http://127.0.0.1:${port}/api`,
    requests,
    botIdentity(token, teamId, userId) {
      identities.set(token, { teamId, userId })
    },
    authTestError(token, error) {
      identities.set(token, { error })
    },
    user(token, userId, answer) {
      users.set(`${token}:${userId}`, answer)
    },
    usersInfoCalls(userId) {
      return requests.filter(
        entry => entry.method === 'users.info' && (userId === undefined || entry.user === userId)
      )
    },
    authTestCalls() {
      return requests.filter(entry => entry.method === 'auth.test')
    },
    reset() {
      identities.clear()
      users.clear()
      requests.length = 0
    },
    async close() {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
