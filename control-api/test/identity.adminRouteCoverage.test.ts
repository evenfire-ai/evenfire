import { describe, expect, it } from 'vitest'
import express from 'express'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createApp } from '../src/app.js'
import { requireAuthForControlUI } from '../src/middleware/controlUIAuth.js'
import { adminRoute } from '../src/services/identity/adminEffect.js'
import { type Mounted, mountedBy } from './helpers/adminRoutes.js'
import { MockGateway } from './mockGateway.js'

/**
 * Every write of an administrator says with `adminRoute` what it does, so that a
 * route without the check before its effect cannot slip in. The lists below are
 * compared with the routes that the application really mounts.
 */

/** GET routes that write all the same. They declare what they do. */
const WRITING_GETS = [
  'GET /admin/llm/providers/:providerId/device/poll',
  'GET /admin/llm/providers/:providerId/connections/:key/device/poll',
  // They sign the person up at the Registry, and get their token there.
  'GET /admin/registry/keys',
  'GET /admin/registry/images',
]

/**
 * A provider sends the browser back to these, without the session of the
 * administrator who started. They finish that administrator's write.
 */
const CALLBACKS = [
  'GET /oauth-callback/remote/:serverName/:installNonce?',
  'GET /oauth-callback/:oauthClientId',
  'GET /auth/codex-subscription/callback',
]

/**
 * For people without a session: they sign in, set up the first administrator, or open
 * a link from a mail. Whoever asks is no administrator yet, and may turn out to be
 * none, so there is no session to check before an effect. The password, the link or
 * the provider says who it is.
 */
const WITHOUT_SESSION = [
  'POST /admin/auth/login',
  'POST /admin/auth/setup',
  'POST /admin/auth/password-reset/request',
  'POST /admin/auth/password-reset/validate',
  'POST /admin/auth/password-reset/complete',
  'POST /admin/auth/control-admin-invitations/validate',
  'POST /admin/auth/control-admin-invitations/complete',
  'POST /admin/auth/control-admin-email-confirmations/validate',
  'POST /admin/auth/control-admin-email-confirmations/complete',
  'POST /admin/auth/oidc/attempts',
  'POST /admin/auth/oidc/complete',
  'POST /admin/auth/oidc/cancel',
]

/**
 * Desktop offers these to members. An administrator whose account is linked to a
 * member reaches them as well, and then writes with the rights of an
 * administrator: through the same handlers as the routes under /gfs, or with a
 * token of an administrator for the file system. Uploads are not among them, their
 * token is always one of the member.
 */
const SHARED_WITH_MEMBERS = [
  'PUT /external/gfs/grants',
  'DELETE /external/gfs/grants/:id',
  'POST /external/gfs/shares',
  'DELETE /external/gfs/shares/:id',
  'PATCH /external/gfs/resources/:id',
  'DELETE /external/gfs/resources/:id',
  'POST /external/gfs/resources/:id/children',
  'PUT /external/gfs/resources/:id/content',
]

/** Proxies take every method, and pass a write on. */
const PROXIES = ['USE /admin/shared-filesystems/:name/proxy', 'USE /gfs/proxy']

/** What else is mounted for every method. It prepares or refuses a request. */
const MIDDLEWARES = [
  'USE /admin',
  'USE /admin/auth',
  'USE /admin/:resource(hosts|contexts|communication-channels|communicationchannels|mcp-servers|mcpservers)',
  'USE /admin/:resource(llmhooks|llm-hooks)',
  'USE /admin/plugin-workload-sdk',
  'USE /admin/llm/providers/:providerId',
  'USE /gfs',
]

/** Routes that change nothing although their method is not GET. */
const READS_DESPITE_THEIR_METHOD: string[] = [
  // Says whose address it is. A GET would have the address in its URL, and so in logs.
  'POST /admin/control-admin-invitations/lookup',
  // Says whether a recipe could be saved.
  'POST /admin/recipes/validate',
  // The provider's callback stores the connection, and checks the administrator again.
  'POST /admin/recipes/:name/oauth/:oauthClientId/connect',
  // Dry runs, which only fetch what the provider publishes.
  'POST /admin/mcp-servers/remote/discover',
  'POST /admin/oauth/discover',
]

const nameOf = ({ method, path }: Mounted) => `${method} ${path}`
const underAdministration = ({ path, guarded }: Mounted) =>
  guarded || /^\/(admin|gfs)(\/|$)/.test(path)
/** What /admin/auth offers without a guard is for people without a session. */
const isAdministrators = (mounted: Mounted) =>
  mounted.guarded || /^\/admin\/(?!auth\/)/.test(mounted.path)

describe('the writes of an administrator', () => {
  const mounted = mountedBy(() => createApp(new MockGateway() as never))
  const routes = mounted.filter(({ method }) => method !== 'USE')
  const named = (names: string[]) => mounted.filter(route => names.includes(nameOf(route)))

  const writes = routes.filter(route => route.method !== 'GET' && isAdministrators(route))
  const byHand = [...WRITING_GETS, ...CALLBACKS, ...SHARED_WITH_MEMBERS, ...PROXIES]
  // The guard in front of a proxy is mounted at the same path.
  const others = named(byHand).filter(route => route.method !== 'USE' || !route.guarded)

  // A lower number means that routes were lost, or are no longer recognized here.
  // Whoever adds a route raises it.
  it('are all found', () => {
    expect(writes).toHaveLength(147)
    expect(others.map(nameOf).sort()).toEqual(byHand.sort())
  })

  it('declare what they do', () => {
    const undeclared = [...writes, ...others].filter(({ effect }) => effect === null)
    expect({
      'use adminRoute in these': undeclared.map(route => `${nameOf(route)} in ${route.file}`),
    }).toEqual({ 'use adminRoute in these': [] })
  })

  it('leave out only the named routes for people without a session', () => {
    const withoutSession = routes.filter(
      ({ method, path, guarded }) => method !== 'GET' && path.startsWith('/admin/auth/') && !guarded
    )
    expect([...new Set(withoutSession.map(nameOf))].sort()).toEqual([...WITHOUT_SESSION].sort())
  })

  it('do not declare that they change nothing', () => {
    const reads = [...writes, ...others].filter(({ effect }) => effect === 'read')
    expect(reads.map(nameOf)).toEqual(READS_DESPITE_THEIR_METHOD)
  })

  it('are not hidden in a handler for every method', () => {
    const unknown = mounted
      .filter(route => route.method === 'USE' && underAdministration(route))
      .map(nameOf)
      .filter(name => !PROXIES.includes(name) && !MIDDLEWARES.includes(name))
    expect(unknown).toEqual([])
  })

  // It writes without asking who administers. A member creates a team through
  // createTeamForMember, which does.
  it('alone reach createTeamInTransaction', () => {
    const src = fileURLToPath(new URL('../src/', import.meta.url))
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter(file => file.endsWith('.ts'))
      .filter(file => /\bcreateTeamInTransaction\b/.test(readFileSync(`${src}${file}`, 'utf8')))
    expect(files.sort()).toEqual([
      'routes/admin/teams.ts',
      'services/directory/index.ts',
      'services/directory/teams.ts',
    ])
  })

  it('speak for one method of a path, not for the others', () => {
    const found = mountedBy(() => {
      const app = express()
      app
        .route('/admin/things')
        .post(adminRoute('database', async () => {}))
        .delete(requireAuthForControlUI, () => {})
      app
        .route('/admin/others')
        .all(requireAuthForControlUI)
        .put(() => {})
      return app
    })
    const described = found
      .filter(({ path }) => path.startsWith('/admin/'))
      .map(({ method, path, effect, guarded }) => [method, path, effect, guarded])
    expect(described).toEqual([
      ['POST', '/admin/things', 'database', false],
      ['DELETE', '/admin/things', null, true],
      ['_ALL', '/admin/others', null, true],
      ['PUT', '/admin/others', null, true],
    ])
  })
})
