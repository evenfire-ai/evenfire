import express from 'express'
import { ApiException } from '@kubernetes/client-node'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import request from 'supertest'
import { installControlApiJwtTestKeys } from '../../../scripts/testing/controlApiJwtTestKeys.js'
import type { K8sGateway } from '../../src/k8s.js'
import { hostAccessQueryResult, memberState } from './hostAccessModel.js'

type FixtureInput = Readonly<{
  userId: string
  hostRef: string
  /** How many 200 of the Host access route to print for each token, each with its own assertion. */
  grants: number
}>

type Answer = { status: number; headers: Record<string, string>; body: string }

/**
 * Prints what control-api answers to rpc-proxy about one Host, on the Host access
 * route and on the wake route, when the user may use it and for each reason why
 * not, with tokens it signed: one for the Host from each of two sessions, and an
 * RPC access token. The routers, their middleware and the internal service gate
 * are the real ones. Only the rows of the database and the Host object are given.
 */
async function main(): Promise<void> {
  installControlApiJwtTestKeys()
  // stdout carries the answers alone.
  process.env.LOG_LEVEL = 'silent'
  // Imported after the keys are installed: control-api reads its config when it loads.
  const [
    { config },
    { pool, rateLimitPool },
    { K8sNotFoundError },
    { requireInternalService, requireInternalToken },
    { createRpcAccessHostsRouter },
    { createRpcAccessUsersRouter },
    { signRpcAccessToken },
    { issueResourceAccessToken },
    { hostObject },
    { clerumErrorHandler },
    { HOST_ACCESS_SQL },
  ] = await Promise.all([
    import('../../src/config.js'),
    import('../../src/db.js'),
    import('../../src/services/resourceService.js'),
    import('../../src/middleware/internalServiceAuth.js'),
    import('../../src/routes/rpc-access/hosts.js'),
    import('../../src/routes/rpc-access/users.js'),
    import('../../src/utils/auth/rpcAuthToken.js'),
    import('../../src/utils/auth/resourceAccessToken.js'),
    import('../helpers/fakeOperationalGateway.js'),
    import('../../src/http/errorHandler.js'),
    import('../../src/services/access/hostAccess.js'),
  ])
  const { userId, hostRef, grants } = JSON.parse(process.argv[2] ?? '') as FixtureInput

  const intact = {
    live: true,
    granted: true,
    enabled: true,
    exists: true,
    state: 'suspended',
    patched: true,
  }
  let world = intact
  let wakesCounted = 0
  const query = async (sql: string, values?: unknown[]) => {
    const access = () =>
      hostAccessQueryResult(memberState(userId, { direct: world.granted ? [hostRef] : [] }), values)
    if (sql.includes('external_user_sessions')) {
      return { rows: [{ session_live: world.live, access: access().rows[0] ?? null }], rowCount: 1 }
    }
    if (sql === HOST_ACCESS_SQL) return access()
    if (sql.includes('host_wake_generations')) {
      return { rows: [{ generation: 1, should_project: true }], rowCount: 1 }
    }
    if (sql.includes('rate_limit_buckets')) {
      wakesCounted += 1
      return { rows: [{ count: wakesCounted }], rowCount: 1 }
    }
    throw new Error(`unexpected query: ${sql}`)
  }
  for (const db of [pool, rateLimitPool]) Object.assign(db, { query })
  const gateway = {
    getResourceExact: async () => {
      if (!world.exists) throw new K8sNotFoundError(`hosts/${hostRef} not found`)
      const host = hostObject(hostRef, { enabled: world.enabled })
      return {
        ...host,
        spec: { ...host.spec, lifecycle: { stateless: true } },
        status: { lifecycle: { state: world.state } },
      }
    },
    patchAnnotationMonotonic: async () => {
      if (!world.patched) throw new ApiException(403, 'Forbidden', undefined, {})
      return {}
    },
  } as unknown as K8sGateway

  const app = express()
  app.use(requireInternalToken)
  app.use('/rpc', requireInternalService('rpc-proxy'))
  app.use(createRpcAccessHostsRouter(gateway))
  app.use(
    createRpcAccessUsersRouter(gateway, {
      bindingService: { bind: async () => undefined as never },
    })
  )

  app.use(clerumErrorHandler)

  // Bound to the loopback address that the client dials: request(app) would listen
  // on every address, where another process can hold the same port and answer.
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')

  const forHost = () =>
    issueResourceAccessToken(
      { sub: userId, sid: randomUUID(), sv: 1 },
      { kind: 'host', ref: hostRef }
    ).token
  const tokens = {
    session: forHost(),
    otherSession: forHost(),
    rpc: signRpcAccessToken({
      sub: userId,
      typ: 'user',
      accessScope: 'user',
      teamId: null,
      scopes: [
        'host:message:invoke',
        'host:approval:write',
        'host:session:read',
        'host:wake:write',
      ],
      hostRefs: [hostRef],
      jti: randomUUID(),
    }),
  }
  const serviceToken = config.internalServiceTokens['rpc-proxy']!

  async function ask(
    route: 'access' | 'bind' | 'wake',
    status: number,
    { change = {}, token = tokens.session, service = serviceToken } = {}
  ): Promise<Answer> {
    world = { ...intact, ...change }
    const path =
      route === 'wake'
        ? `/rpc/hosts/${hostRef}/wake`
        : `/rpc/access/users/${userId}/mcp-hosts/${hostRef}`
    const body = { runId: randomUUID(), sessionId: 'session-1', origin: 'direct_chat' }
    const response = await request(server)
      [route === 'access' ? 'get' : 'post'](path)
      .set('authorization', `Bearer ${service}`)
      .set('x-service-token', 'rpc-proxy')
      .set('x-rpc-access-token', token)
      .send(route === 'bind' ? body : undefined)
    if (response.status !== status) {
      throw new Error(`${route} answered ${response.status} ${response.text}, expected ${status}`)
    }
    return {
      status,
      headers: response.headers as Record<string, string>,
      body: response.text,
    }
  }
  const refusalsOf = async (route: 'access' | 'wake') => ({
    session_not_live: await ask(route, 401, { change: { live: false } }),
    grant_missing: await ask(route, 403, { change: { granted: false } }),
    host_disabled: await ask(route, 403, { change: { enabled: false } }),
    host_missing: await ask(route, 403, { change: { exists: false } }),
    invalid_token: await ask(route, 401, { token: `${tokens.session.slice(0, -4)}AAAA` }),
    service_credential: await ask(route, 401, { service: randomBytes(24).toString('hex') }),
  })

  // An assertion ends with the token it was asked with.
  const forEachToken = async <T>(emit: (token: string) => Promise<T>) => ({
    session: await emit(tokens.session),
    otherSession: await emit(tokens.otherSession),
    rpc: await emit(tokens.rpc),
  })
  const access = {
    ...(await refusalsOf('access')),
    granted: await forEachToken(async token => {
      const answers: Answer[] = []
      for (let i = 0; i < grants; i += 1) answers.push(await ask('access', 200, { token }))
      return answers
    }),
  }
  const wake = {
    ...(await refusalsOf('wake')),
    // The Kubernetes API does not let control-api record the wake.
    kubernetes_forbidden: await ask('wake', 403, { change: { patched: false } }),
    requested: await ask('wake', 202),
    active: await ask('wake', 200, { change: { state: 'active' } }),
    rate_limited: undefined as Answer | undefined,
  }
  wakesCounted = config.hostWakeRlPerMin
  wake.rate_limited = await ask('wake', 429)
  const bind = await forEachToken(token => ask('bind', 200, { token }))
  server.close()
  process.stdout.write(`${JSON.stringify({ tokens, access, bind, wake })}\n`)
}

void main()
