import { beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Router } from 'express'
import request from 'supertest'

const services = vi.hoisted(() => ({
  createAdminUser: vi.fn(),
  provisionMemberFromAdmin: vi.fn(),
  prepareCommunicationChannelGrant: vi.fn(),
  upsertGrant: vi.fn(),
  deleteGrant: vi.fn(),
  replaceWorkflowRecipeGrants: vi.fn(),
  authenticateAdminSession: vi.fn(),
}))

// The database of every transaction. Its row says that a proof is current; the
// refusal of a stale one is tested in the PostgreSQL suites.
vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  withTransaction: async (work: (db: unknown) => Promise<unknown>) =>
    work({
      query: async () => ({
        rows: [{ isolation: 'read committed', condition: null, model: 'glm-4.7' }],
        rowCount: 1,
      }),
    }),
}))
vi.mock('../src/services/identity/currentAuthority.js', () => ({
  currentAuthority: async () => ({ mode: 'canonical' }),
}))
vi.mock('../src/services/rateLimiterService.js', () => ({
  checkAndIncrement: async () => ({
    allowed: true,
    backendAvailable: true,
    remaining: 1,
    resetMs: 0,
    windowStartMs: 0,
    count: 1,
  }),
}))
vi.mock('../src/services/directory/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/directory/index.js')>()),
  createAdminUser: services.createAdminUser,
}))
vi.mock('../src/services/directory/adminProvisioning.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/directory/adminProvisioning.js')>()),
  provisionMemberFromAdmin: services.provisionMemberFromAdmin,
}))
vi.mock('../src/services/communicationChannelGrantCarrier.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/communicationChannelGrantCarrier.js')>()),
  prepareCommunicationChannelGrant: services.prepareCommunicationChannelGrant,
}))
vi.mock('../src/services/pluginWorkloadSdkDb.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/pluginWorkloadSdkDb.js')>()),
  listGrants: async () => [],
  upsertGrant: services.upsertGrant,
  deleteGrant: services.deleteGrant,
}))

vi.mock('../src/services/workflows/workflowGrantManagementService.js', async importOriginal => ({
  ...(await importOriginal<
    typeof import('../src/services/workflows/workflowGrantManagementService.js')
  >()),
  replaceWorkflowRecipeGrants: services.replaceWorkflowRecipeGrants,
}))
vi.mock('../src/services/adminSessionAuth.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/adminSessionAuth.js')>()),
  authenticateAdminSession: services.authenticateAdminSession,
}))

const { createAdminControlAdminsRouter } = await import('../src/routes/admin/controlAdmins.js')
const { createAdminPluginWorkloadSdkRouter } =
  await import('../src/routes/admin/pluginWorkloadSdk.js')
const { createAdminResourcesRouter } = await import('../src/routes/admin/resources.js')
const { createAdminUsersRouter } = await import('../src/routes/admin/users.js')
const { createAdminWorkflowGrantRoutes } =
  await import('../src/routes/admin/workflows/grants.routes.js')
const { writeWithProof } = await import('../src/services/identity/adminEffect.js')
const { currentAdministrativeRequestContext } =
  await import('../src/services/tracing/adminOperationContext.js')

const ID = '11111111-1111-4111-8111-111111111111'
const gateway = {
  getResource: async () => ({ spec: { pluginWorkloadSdk: {} } }),
  updateResource: async () => ({}),
} as never

const oldAccount = [{ sub: ID }, ID] as const
const member = [
  { sub: ID, proof: { userId: ID, generation: '3' } },
  { namespace: 'canonical_admin', id: ID, generation: '3' },
] as const

const requestBy = (router: Router, adminAuth: object) => {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    Object.assign(req, { adminAuth })
    next()
  })
  app.use(router)
  return request(app)
}

beforeEach(() => {
  for (const service of Object.values(services)) service.mockReset()
})

// The services write what they are given, also where no event says more about it.
describe.each([
  ['an old administrator account', ...oldAccount],
  ['a member who is an administrator', ...member],
])('a route tells the service that %s acted', (_who, adminAuth, expected) => {
  it('when it creates a user', async () => {
    services.createAdminUser.mockResolvedValue({ id: ID })
    await requestBy(createAdminUsersRouter(gateway), adminAuth)
      .post('/admin/users')
      .send({ email: 'fixture@example.test' })
      .expect(201)
    expect(services.createAdminUser).toHaveBeenCalledWith(
      expect.objectContaining({ operatorSub: expected })
    )
  })

  it('when it makes an administrator a member', async () => {
    services.provisionMemberFromAdmin.mockResolvedValue({ error: 'admin_not_found' })
    await requestBy(createAdminControlAdminsRouter(gateway), adminAuth)
      .post(`/admin/control-admins/${ID}/member`)
      .send({})
      .expect('proof' in adminAuth ? 409 : 404)
    // An administrator who is a member account has nobody to do that for.
    if ('proof' in adminAuth) expect(services.provisionMemberFromAdmin).not.toHaveBeenCalled()
    else
      expect(services.provisionMemberFromAdmin).toHaveBeenCalledWith(
        expect.objectContaining({ operatorSub: expected })
      )
  })

  it('when it opens a channel to everyone', async () => {
    services.prepareCommunicationChannelGrant.mockResolvedValue({
      kind: 'host_missing',
      errors: [],
    })
    await requestBy(createAdminResourcesRouter(gateway), adminAuth)
      .post('/admin/communication-channels')
      .send({
        metadata: { name: 'support' },
        spec: { hostRef: 'agent-a', access: { mode: 'workspace', users: [], teams: [] } },
      })
      .expect(422)
    expect(services.prepareCommunicationChannelGrant).toHaveBeenCalledWith(
      expect.objectContaining({ operatorSub: expected })
    )
  })

  it('when it saves or removes a plugin grant', async () => {
    const plugin = requestBy(createAdminPluginWorkloadSdkRouter({ gateway }), adminAuth)
    services.upsertGrant.mockResolvedValue({ id: ID, promptTargets: [] })
    services.deleteGrant.mockResolvedValue(true)
    await plugin.post('/admin/plugin-workload-sdk/grants').send({
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'fixture-recipe',
      capabilityFamily: 'promptBridge',
      provider: 'zai',
      allowedModels: ['glm-4.7'],
      promptTargets: [
        {
          targetRef: 'primary-zai',
          provider: 'zai',
          model: 'glm-4.7',
          credentialSlot: 'zai-api-key',
        },
      ],
      defaultTargetRef: 'primary-zai',
      allowedCallers: ['api'],
    })
    expect(services.upsertGrant.mock.calls.map(call => call[1])).toEqual([expected])

    await plugin
      .delete(`/admin/plugin-workload-sdk/grants/${ID}`)
      .query({ recipeNamespace: 'sandbox-recipes', recipeName: 'fixture-recipe' })
    expect(services.deleteGrant.mock.calls.map(call => call[3])).toEqual([expected])
  })

  it('when it says who may start a workflow, also in the context of the request', async () => {
    services.authenticateAdminSession.mockResolvedValue(adminAuth)
    const contexts: unknown[] = []
    // The service checks the administrator itself, in the transaction that writes.
    services.replaceWorkflowRecipeGrants.mockImplementation(({ proof }) =>
      writeWithProof(proof ?? 'old_account', async () => {
        contexts.push(currentAdministrativeRequestContext())
        return { userIds: [], added: 0, removed: 0 }
      })
    )
    await requestBy(createAdminWorkflowGrantRoutes(gateway), {})
      .put('/admin/workflows/sandbox-recipes/fixture-recipe/grants')
      .set('Authorization', 'Bearer test-token')
      .send({ userIds: [] })
      .expect(200)
    expect(services.replaceWorkflowRecipeGrants).toHaveBeenCalledWith(
      expect.objectContaining({ operatorUserId: expected })
    )
    // Without an actor in the context the operator is an old account.
    expect(contexts).toEqual([
      {
        operatorSub: ID,
        requestId: null,
        ...(typeof expected === 'string' ? {} : { actor: expected }),
      },
    ])
  })
})
