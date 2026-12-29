import { once } from 'node:events'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * A fake Slack Web API that answers `auth.test` per bot token. Tests point
 * `config.workflowApprovalSlackApiRoot` at `baseUrl`. Every request is
 * recorded with the bearer token it carried, so a test can count calls and
 * see which Secret's token reached Slack.
 */
export type FakeAuthTestAnswer =
  | { kind: 'identity'; userId?: string; teamId?: string }
  | { kind: 'json'; status: number; body: unknown; headers?: Record<string, string> }
  | { kind: 'hang' }
  /** Sends a 2xx status and its headers, then never ends the body. */
  | { kind: 'hangBody'; status: number }

export type FakeSlackAuthTest = {
  baseUrl: string
  requests: Array<{ path: string; token: string }>
  answer(token: string, answer: FakeAuthTestAnswer): void
  identity(token: string, teamId: string, userId: string): void
  reset(): void
  close(): Promise<void>
}

export async function startFakeSlackAuthTest(): Promise<FakeSlackAuthTest> {
  const answers = new Map<string, FakeAuthTestAnswer>()
  const requests: Array<{ path: string; token: string }> = []
  const hanging: ServerResponse[] = []

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '')
    requests.push({ path: req.url ?? '', token })
    req.resume()
    const answer = answers.get(token)
    if (!answer) {
      // An unconfigured token is a test mistake: answer with a status no
      // assertion expects, so it shows up as `http_418`.
      res.writeHead(418, { 'content-type': 'application/json' }).end('{}')
      return
    }
    if (answer.kind === 'hang') {
      hanging.push(res)
      return
    }
    if (answer.kind === 'hangBody') {
      res.writeHead(answer.status, { 'content-type': 'application/json' })
      res.flushHeaders()
      hanging.push(res)
      return
    }
    if (answer.kind === 'json') {
      res
        .writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers })
        .end(JSON.stringify(answer.body))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        ok: true,
        url: 'https://fixture-workspace.slack.com/',
        team: 'fixture workspace',
        user: 'fixture-bot',
        ...(answer.teamId === undefined ? {} : { team_id: answer.teamId }),
        ...(answer.userId === undefined ? {} : { user_id: answer.userId }),
        bot_id: 'BFIXTURE01',
      })
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port

  return {
    baseUrl: `http://127.0.0.1:${port}/api`,
    requests,
    answer(token, answer) {
      answers.set(token, answer)
    },
    identity(token, teamId, userId) {
      answers.set(token, { kind: 'identity', teamId, userId })
    },
    reset() {
      answers.clear()
      requests.length = 0
      for (const res of hanging.splice(0)) res.destroy()
    },
    async close() {
      for (const res of hanging.splice(0)) res.destroy()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
