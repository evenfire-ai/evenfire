import express from 'express'
import { randomUUID } from 'node:crypto'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  hostAccessQueryResult,
  memberState,
} from '../../../control-api/test/fixtures/hostAccessModel.js'
import {
  createFakeOperationalGateway,
  hostObject,
} from '../../../control-api/test/helpers/fakeOperationalGateway.js'

export const USER = '11111111-1111-4111-8111-111111111111'

/** `resource` is the token for one Host; `rpc` is the RPC access token. */
export type TokenKind = 'resource' | 'rpc'

export type ControlApi = {
  baseUrl: string
  /** Whether the session of the resource tokens is live. */
  sessionLive: boolean
  issue(kind: TokenKind, ttlSeconds: number): string
  close(): Promise<void>
}

/** Serves an app on the loopback address. */
export async function serve(app: express.Express): Promise<{ url: string; server: Server }> {
  const server = createServer(app)
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server }
}

export async function stop(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise(done => server.close(done))
}

/**
 * control-api's own signers and Host access route, in this process so that they
 * share its clock. Only the rows of the database and the Host object are given.
 * The caller installs the JWT test keys before.
 */
export async function startControlApi(hostRef: string): Promise<ControlApi> {
  const [
    { config },
    { createRpcAccessUsersRouter },
    { signRpcAccessToken },
    { issueResourceAccessToken },
  ] = await Promise.all([
    import('../../../control-api/src/config.js'),
    import('../../../control-api/src/routes/rpc-access/users.js'),
    import('../../../control-api/src/utils/auth/rpcAuthToken.js'),
    import('../../../control-api/src/utils/auth/resourceAccessToken.js'),
  ])
  const grants = memberState(USER, { direct: [hostRef] })
  const { gateway } = createFakeOperationalGateway({ objects: { hosts: [hostObject(hostRef)] } })
  const app = express()
  app.use(
    createRpcAccessUsersRouter(gateway as never, {
      bindingService: { bind: async () => undefined as never },
      db: {
        query: async (sql: string, values?: unknown) => {
          const access = hostAccessQueryResult(grants, values)
          if (!sql.includes('external_user_sessions')) return access
          const row = { session_live: controlApi.sessionLive, access: access.rows[0] ?? null }
          return { rows: [row], rowCount: 1 }
        },
      } as never,
    })
  )
  const { url, server } = await serve(app)
  const controlApi: ControlApi = {
    baseUrl: url,
    sessionLive: true,
    issue(kind, ttlSeconds) {
      if (kind === 'rpc') {
        const claims = {
          sub: USER,
          typ: 'user' as const,
          accessScope: 'user' as const,
          teamId: null,
          scopes: ['host:status:read' as const, 'host:activity:read' as const],
          hostRefs: [hostRef],
          jti: randomUUID(),
        }
        return signRpcAccessToken(claims, { ttlSeconds })
      }
      const configured = config.resourceTokenTtlSeconds
      config.resourceTokenTtlSeconds = ttlSeconds
      try {
        const session = { sub: USER, sid: randomUUID(), sv: 1 }
        return issueResourceAccessToken(session, { kind: 'host', ref: hostRef }).token
      } finally {
        config.resourceTokenTtlSeconds = configured
      }
    },
    close: () => stop(server),
  }
  return controlApi
}
